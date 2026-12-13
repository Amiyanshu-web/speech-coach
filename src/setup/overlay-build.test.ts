import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BUILD_HINT, buildOverlay } from "./overlay-build";

const REPO = "/work/speech-coach";
const OUT = "/data/bin/speech-coach-overlay";

type Call = [string, ...unknown[]];

const harness = (opts: { status?: number | null; stderr?: string; throwOn?: "run" | "mkdir" | "rename" } = {}) => {
  const calls: Call[] = [];
  const deps = {
    repoDir: REPO,
    outPath: OUT,
    mkdir: (dir: string) => {
      calls.push(["mkdir", dir]);
      if (opts.throwOn === "mkdir") throw new Error("mkdir boom");
    },
    run: (command: string, args: string[]) => {
      calls.push(["run", command, args]);
      if (opts.throwOn === "run") throw new Error("spawn xcrun ENOENT");
      return { status: opts.status === undefined ? 0 : opts.status, stderr: opts.stderr };
    },
    rename: (from: string, to: string) => {
      calls.push(["rename", from, to]);
      if (opts.throwOn === "rename") throw new Error("rename boom");
    },
  };
  return { deps, calls };
};

const names = (calls: Call[]) => calls.map((c) => c[0]);

describe("buildOverlay", () => {
  test("creates the output folder, compiles to a .new file, then renames it into place", () => {
    const { deps, calls } = harness();
    const result = buildOverlay(deps);
    expect(result).toEqual({ ok: true, value: undefined });
    expect(calls).toEqual([
      ["mkdir", "/data/bin"],
      [
        "run",
        "xcrun",
        ["swiftc", "-swift-version", "5", "-O", `${REPO}/overlay/SpeechCoachOverlay.swift`, "-o", `${OUT}.new`],
      ],
      ["rename", `${OUT}.new`, OUT],
    ]);
  });

  test("a non-zero status returns the first 300 stderr characters and the hint, and never renames", () => {
    const { deps, calls } = harness({ status: 1, stderr: `${"a".repeat(300)}TAIL` });
    const result = buildOverlay(deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("a".repeat(300));
    expect(result.error).not.toContain("TAIL");
    expect(result.error).toContain(BUILD_HINT);
    expect(names(calls)).not.toContain("rename");
  });

  test("a null status (killed process) counts as a failure", () => {
    const { deps, calls } = harness({ status: null });
    const result = buildOverlay(deps);
    expect(result.ok).toBe(false);
    expect(names(calls)).not.toContain("rename");
  });

  test("a throwing run returns err with the hint, without renaming", () => {
    const { deps, calls } = harness({ throwOn: "run" });
    const result = buildOverlay(deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain(BUILD_HINT);
    expect(names(calls)).not.toContain("rename");
  });

  test("a throwing mkdir returns err and does not run the compiler", () => {
    const { deps, calls } = harness({ throwOn: "mkdir" });
    const result = buildOverlay(deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("mkdir boom");
    expect(names(calls)).not.toContain("run");
  });

  test("a throwing rename returns err", () => {
    const { deps } = harness({ throwOn: "rename" });
    const result = buildOverlay(deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("rename boom");
  });

  test("imports nothing from bun:sqlite (INV-2)", () => {
    const source = readFileSync(join(import.meta.dir, "overlay-build.ts"), "utf8");
    expect(source).not.toContain("bun:sqlite");
  });
});

const SWIFT_PATH = join(import.meta.dir, "../../overlay/SpeechCoachOverlay.swift");

// A missing file reads as "" so every test fails on its assertions, not on a throw.
const stripSwiftComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const swift = stripSwiftComments(existsSync(SWIFT_PATH) ? readFileSync(SWIFT_PATH, "utf8") : "");

// The body of `func <name>(`, from its first `{` to the matching `}`; "" when absent.
const functionBody = (source: string, name: string): string => {
  const start = source.indexOf(`func ${name}(`);
  if (start < 0) return "";
  const open = source.indexOf("{", start);
  if (open < 0) return "";
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}") depth--;
    if (depth === 0) return source.slice(open + 1, i);
  }
  return "";
};

const VISIBILITY_CALL = /\border(Front\w*|Out)\(/g;
const visibilityCalls = (text: string) => text.match(VISIBILITY_CALL) ?? [];

describe("SpeechCoachOverlay.swift", () => {
  test("is a single AppKit file with a Carbon hotkey", () => {
    expect(swift).toContain("import AppKit");
    expect(swift).toContain("import Carbon");
    expect(swift).toContain("NSApplication.shared");
    expect(swift).toContain(".accessory");
    expect(swift).toContain("RegisterEventHotKey(");
    expect(swift).toContain("kVK_ANSI_S");
    expect(swift).toMatch(/controlKey\s*\|\s*optionKey/);
    expect(swift).toContain("@convention(c)");
  });

  test("the panel never takes focus or a click (INV-6)", () => {
    expect(swift).toContain("final class OverlayPanel: NSPanel");
    expect(swift).toMatch(/override var canBecomeKey: Bool \{ (false|return false) \}/);
    expect(swift).toMatch(/override var canBecomeMain: Bool \{ (false|return false) \}/);
    expect(swift).toContain(".nonactivatingPanel");
    expect(swift).toContain("ignoresMouseEvents = true");
    expect(swift).toContain("sharingType = .none");
  });

  test("only toggleVisibility and applyStartupVisibility change visibility (INV-7)", () => {
    const toggle = functionBody(swift, "toggleVisibility");
    const startup = functionBody(swift, "applyStartupVisibility");
    const rejoin = functionBody(swift, "rejoinActiveSpace");
    expect(visibilityCalls(swift)).toHaveLength(4);
    expect(visibilityCalls(toggle).sort()).toEqual(["orderFrontRegardless(", "orderOut("]);
    expect(visibilityCalls(startup)).toEqual(["orderFrontRegardless("]);
    expect(visibilityCalls(rejoin)).toEqual(["orderFrontRegardless("]);
  });

  test("the hotkey and start-up set wantsVisible, and the toggle reads it, not panel.isVisible (INV-7)", () => {
    const toggle = functionBody(swift, "toggleVisibility");
    const startup = functionBody(swift, "applyStartupVisibility");
    expect(toggle).toContain("wantsVisible");
    expect(toggle).not.toContain("isVisible");
    expect(toggle).toMatch(/wantsVisible = false/);
    expect(toggle).toMatch(/wantsVisible = true/);
    expect(startup).toMatch(/wantsVisible = true/);
  });

  test("a Space change re-attaches the panel only when it should be visible (INV-7)", () => {
    const rejoin = functionBody(swift, "rejoinActiveSpace");
    const guardAt = rejoin.indexOf("guard wantsVisible");
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(rejoin.indexOf("orderFrontRegardless(")).toBeGreaterThan(guardAt);
    expect(rejoin).not.toContain("wantsVisible =");
    expect(swift).toMatch(
      /NSWorkspace\.shared\.notificationCenter\.addObserver\(\s*forName: NSWorkspace\.activeSpaceDidChangeNotification[\s\S]*?rejoinActiveSpace\(\)/,
    );
    expect(swift).toMatch(/forName: NSWorkspace\.didWakeNotification[\s\S]*?rejoinActiveSpace\(\)[\s\S]*?\}\)/);
  });

  test("the screen-saver level is set after isFloatingPanel, which would reset it to floating", () => {
    const floating = swift.indexOf("isFloatingPanel = true");
    const level = swift.indexOf("level = .screenSaver");
    expect(floating).toBeGreaterThanOrEqual(0);
    expect(level).toBeGreaterThan(floating);
  });

  test("the hotkey toggles the flag file: create to hide, delete to show (INV-7)", () => {
    const toggle = functionBody(swift, "toggleVisibility");
    expect(toggle).toContain("createFile(atPath:");
    expect(toggle).toContain("removeItem(atPath:");
  });

  test("start-up checks the hidden flag before it shows the panel (INV-7)", () => {
    const startup = functionBody(swift, "applyStartupVisibility");
    const check = startup.indexOf("fileExists(atPath:");
    const show = startup.indexOf("orderFrontRegardless(");
    expect(check).toBeGreaterThanOrEqual(0);
    expect(show).toBeGreaterThan(check);
  });

  test("no other way to change visibility appears (INV-7)", () => {
    expect(swift).toContain("func toggleVisibility(");
    for (const banned of ["isVisible =", ".setIsVisible(", ".makeKey("]) {
      expect(swift).not.toContain(banned);
    }
    expect(swift).not.toMatch(/\.alphaValue\s*=\s*0(?![.\d])/);
  });

  test("uses no network, no subprocess and no Wispr file (INV-1)", () => {
    expect(swift).toContain("import AppKit");
    for (const banned of ["URLSession", "NWConnection", "URL(string:", "import Network", "flow.sqlite", "Wispr"]) {
      expect(swift).not.toContain(banned);
    }
    expect(swift).not.toMatch(/\bProcess\b/);
  });

  test("reads its two paths from the command line and exits 2 on a wrong count", () => {
    expect(swift).toContain("CommandLine.arguments");
    expect(swift).toContain("exit(2)");
  });

  test("an unreadable feed shows the fallback line", () => {
    expect(swift).toContain('"Speech Coach: nothing to show yet"');
    expect(swift).toContain("JSONDecoder");
  });

  test("the panel floats on every space and re-places itself on screen change and wake", () => {
    expect(swift).toContain("hidesOnDeactivate = false");
    expect(swift).toContain("isFloatingPanel = true");
    expect(swift).toContain("didChangeScreenParametersNotification");
    expect(swift).toContain("didWakeNotification");
  });

  test("a feed whose version is not 1 is rejected", () => {
    expect(swift).toMatch(/\.version\s*(==|!=)\s*1\b/);
  });

  test("package.json typechecks the Swift file as part of check", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
    expect(pkg.scripts["check:swift"]).toBe("xcrun swiftc -swift-version 5 -typecheck overlay/SpeechCoachOverlay.swift");
    expect(pkg.scripts.check).toContain("bun run check:swift");
  });
});
