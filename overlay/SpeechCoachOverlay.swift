// Speech Coach overlay: a click-through panel that shows today's feed in the top-right corner.
// Usage: speech-coach-overlay <feed.json> <hidden-flag-file>
import AppKit
import Carbon

let panelWidth: CGFloat = 320
let screenMargin: CGFloat = 16
let textPadding: CGFloat = 12
let panelAlpha: CGFloat = 0.7
let staleFactor: CGFloat = 0.5
let cornerRadius: CGFloat = 10
let refreshInterval: TimeInterval = 15
let titleSize: CGFloat = 11
let mainSize: CGFloat = 13
let noteSize: CGFloat = 12
let fallbackLine = "Speech Coach: nothing to show yet"

func logLine(_ message: String) {
  FileHandle.standardError.write(Data(("speech-coach-overlay: " + message + "\n").utf8))
}

struct FeedItem: Decodable {
  let main: String
  let note: String
}

struct FeedSection: Decodable {
  let title: String
  let items: [FeedItem]
}

struct Feed: Decodable {
  let version: Int
  let day: String
  let sections: [FeedSection]
}

struct VersionProbe: Decodable {
  let version: Int
}

enum FeedState: Equatable {
  case shown
  case missing
  case badJSON
  case wrongVersion(Int)
}

final class OverlayPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

let dayFormatter: DateFormatter = {
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "en_US_POSIX")
  formatter.timeZone = TimeZone.autoupdatingCurrent
  formatter.dateFormat = "yyyy-MM-dd"
  return formatter
}()

func localDay() -> String {
  dayFormatter.string(from: Date())
}

func decodeFeed(_ bytes: Data?) -> (Feed?, FeedState) {
  guard let bytes else { return (nil, .missing) }
  let decoder = JSONDecoder()
  guard let probe = try? decoder.decode(VersionProbe.self, from: bytes) else { return (nil, .badJSON) }
  guard probe.version == 1 else { return (nil, .wrongVersion(probe.version)) }
  guard let feed = try? decoder.decode(Feed.self, from: bytes) else { return (nil, .badJSON) }
  return (feed, .shown)
}

func styledText(_ feed: Feed?, stale: Bool) -> NSAttributedString {
  let fade: CGFloat = stale ? staleFactor : 1
  let titleAttrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: titleSize, weight: .semibold),
    .foregroundColor: NSColor.white.withAlphaComponent(0.6 * fade),
  ]
  let mainAttrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.boldSystemFont(ofSize: mainSize),
    .foregroundColor: NSColor.white.withAlphaComponent(fade),
  ]
  let noteAttrs: [NSAttributedString.Key: Any] = [
    .font: NSFont.systemFont(ofSize: noteSize),
    .foregroundColor: NSColor.white.withAlphaComponent(0.75 * fade),
  ]
  let text = NSMutableAttributedString()
  guard let feed, !feed.sections.isEmpty else {
    text.append(NSAttributedString(string: fallbackLine, attributes: noteAttrs))
    return text
  }
  for (index, section) in feed.sections.enumerated() {
    if index > 0 { text.append(NSAttributedString(string: "\n", attributes: noteAttrs)) }
    text.append(NSAttributedString(string: section.title.uppercased(), attributes: titleAttrs))
    for item in section.items {
      text.append(NSAttributedString(string: "\n" + item.main, attributes: mainAttrs))
      if !item.note.isEmpty {
        text.append(NSAttributedString(string: "  " + item.note, attributes: noteAttrs))
      }
    }
  }
  return text
}

final class OverlayController {
  let feedPath: String
  let hiddenPath: String
  let panel: OverlayPanel
  let effect: NSVisualEffectView
  let label: NSTextField
  var lastBytes: Data?
  var lastDay = ""
  var hasDrawn = false
  var lastState: FeedState?
  var timer: Timer?
  var observers: [NSObjectProtocol] = []
  // What the person chose with the hotkey. panel.isVisible can stay true on a Space the panel has left.
  var wantsVisible = false

  init(feedPath: String, hiddenPath: String) {
    self.feedPath = feedPath
    self.hiddenPath = hiddenPath
    panel = OverlayPanel(
      contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: 40),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    // isFloatingPanel resets the level to floating, so it comes first.
    panel.isFloatingPanel = true
    panel.level = .screenSaver
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.sharingType = .none
    panel.alphaValue = panelAlpha

    effect = NSVisualEffectView()
    effect.material = .hudWindow
    effect.state = .active
    effect.blendingMode = .behindWindow
    effect.wantsLayer = true
    effect.layer?.cornerRadius = cornerRadius
    effect.layer?.masksToBounds = true

    label = NSTextField(labelWithAttributedString: NSAttributedString(string: ""))
    label.isSelectable = false
    label.maximumNumberOfLines = 0
    label.lineBreakMode = .byWordWrapping
    label.preferredMaxLayoutWidth = panelWidth - 2 * textPadding
    effect.addSubview(label)
    panel.contentView = effect
  }

  func start() {
    refresh()
    timer = Timer.scheduledTimer(withTimeInterval: refreshInterval, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.refresh() }
    }
    observers.append(NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.place() }
    })
    observers.append(NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.place()
        self?.rejoinActiveSpace()
      }
    })
    observers.append(NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.activeSpaceDidChangeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.rejoinActiveSpace() }
    })
  }

  // macOS can drop the panel from a full-screen Space; ordering it front again puts it back on the
  // Space the person is looking at. A hidden panel stays hidden.
  func rejoinActiveSpace() {
    guard wantsVisible else { return }
    panel.orderFrontRegardless()
  }

  // Redraws only when the bytes or the local day changed; never changes visibility.
  func refresh() {
    let bytes = FileManager.default.contents(atPath: feedPath)
    let today = localDay()
    if hasDrawn && bytes == lastBytes && today == lastDay { return }
    hasDrawn = true
    lastBytes = bytes
    lastDay = today
    let (feed, state) = decodeFeed(bytes)
    if state != lastState {
      lastState = state
      switch state {
      case .shown: logLine("showing feed")
      case .missing: logLine("feed file missing: " + feedPath)
      case .badJSON: logLine("feed file is not valid JSON")
      case .wrongVersion(let version): logLine("feed version " + String(version) + " is not supported")
      }
    }
    label.attributedStringValue = styledText(feed, stale: feed.map { $0.day != today } ?? false)
    place()
  }

  func place() {
    let textWidth = panelWidth - 2 * textPadding
    let textHeight = ceil(
      label.cell?.cellSize(forBounds: NSRect(x: 0, y: 0, width: textWidth, height: .greatestFiniteMagnitude)).height ?? 0
    )
    let height = textHeight + 2 * textPadding
    label.frame = NSRect(x: textPadding, y: textPadding, width: textWidth, height: textHeight)
    guard let screen = NSScreen.screens.first else { return }
    let visible = screen.visibleFrame
    let origin = NSPoint(x: visible.maxX - panelWidth - screenMargin, y: visible.maxY - height - screenMargin)
    panel.setFrame(NSRect(origin: origin, size: NSSize(width: panelWidth, height: height)), display: true)
  }

  // The flag file stores visibility across restarts; wantsVisible holds it while running.
  func toggleVisibility() {
    let files = FileManager.default
    if wantsVisible {
      wantsVisible = false
      if !files.createFile(atPath: hiddenPath, contents: Data()) {
        logLine("could not create hidden flag: " + hiddenPath)
      }
      panel.orderOut(nil)
    } else {
      do {
        if files.fileExists(atPath: hiddenPath) { try files.removeItem(atPath: hiddenPath) }
      } catch {
        logLine("could not remove hidden flag: " + error.localizedDescription)
      }
      wantsVisible = true
      panel.orderFrontRegardless()
    }
  }

  func applyStartupVisibility() {
    if FileManager.default.fileExists(atPath: hiddenPath) {
      logLine("starting hidden")
      return
    }
    wantsVisible = true
    panel.orderFrontRegardless()
  }
}

let arguments = CommandLine.arguments
if arguments.count != 3 {
  logLine("usage: speech-coach-overlay <feed.json> <hidden-flag-file>")
  exit(2)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

let controller = OverlayController(feedPath: arguments[1], hiddenPath: arguments[2])

let hotKeySignature = OSType(0x5343_4f56)
let hotKeyNumber: UInt32 = 1

let hotKeyHandler: @convention(c) (EventHandlerCallRef?, EventRef?, UnsafeMutableRawPointer?) -> OSStatus = { _, event, _ in
  guard let event else { return OSStatus(eventNotHandledErr) }
  var pressed = EventHotKeyID()
  let status = GetEventParameter(
    event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil,
    MemoryLayout<EventHotKeyID>.size, nil, &pressed
  )
  guard status == noErr, pressed.signature == hotKeySignature, pressed.id == hotKeyNumber else {
    return OSStatus(eventNotHandledErr)
  }
  MainActor.assumeIsolated { controller.toggleVisibility() }
  return noErr
}

// Kept for the process lifetime; the hotkey is never unregistered.
var hotKeyRef: EventHotKeyRef?

func registerHotKey() {
  var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
  let installStatus = InstallEventHandler(GetApplicationEventTarget(), hotKeyHandler, 1, &eventType, nil, nil)
  if installStatus != noErr {
    logLine("could not install the hotkey handler, status " + String(installStatus))
    return
  }
  let hotKeyID = EventHotKeyID(signature: hotKeySignature, id: hotKeyNumber)
  let status = RegisterEventHotKey(
    UInt32(kVK_ANSI_S), UInt32(controlKey | optionKey), hotKeyID, GetApplicationEventTarget(), 0, &hotKeyRef
  )
  if status != noErr {
    logLine("could not register Ctrl+Option+S, status " + String(status) + "; running without the hotkey")
  }
}

controller.start()
registerHotKey()
controller.applyStartupVisibility()
app.run()
