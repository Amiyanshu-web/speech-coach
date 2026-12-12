# Speech Coach

Speech Coach is a small app for your Mac that helps you improve your spoken English. It reads what
you dictate with [Wispr Flow](https://wisprflow.ai), finds your grammar, word-choice, filler-word
and pronunciation mistakes, and shows them on a private website on your own computer. Every
morning it also suggests 5 new words that fit your level.

> Speech Coach is a personal side project. It is not made by, or connected to, Wispr. It reads
> Wispr Flow's local database, which has no official public format, so a Wispr update can break it.

## What it does

Every day, two jobs run in the background:

1. **At 21:00, the night job runs.**
   1. It copies the day's dictations from Wispr Flow's local database. It only reads that
      database and never changes it.
   2. It sends the text to Claude, which finds grammar, word-choice and filler-word mistakes.
   3. It sends the recordings to Gemini, which gives notes on pronunciation.
   4. It saves the mistakes and writes a short lesson for each day.
2. **In the morning, when you start using your Mac (from 06:00), the morning job runs.** It asks Claude for 5 new words that fit your technical
   level and your recent mistakes, then shows a Mac notification. If you set up Slack, it also
   sends you one Slack message with yesterday's top 3 fixes, the 5 words, and links to the website.

A third background process keeps the website running at <http://127.0.0.1:4777>. It has five tabs:

| Tab | What you see |
|---|---|
| **Today** | Three parts, in this order. **Learn today**: the 5 new words, each with its meaning, your own sentence, that sentence rewritten with the word, and an example. **Fix these first**: the top 3 mistakes, the ones you repeat first, with a practice line. Before the night check, these are yesterday's. **All mistakes**: closed until you open it, with filters, and under each one "What Wispr heard" shows your exact words and plays your recording. |
| **Calendar** | One dot per day. A darker dot means more mistakes. Click a day to open it. |
| **Repeats** | The mistakes you make again and again, with how many days each one appeared. |
| **Search** | Find any word or phrase in everything you have dictated, or in the saved mistakes. |
| **Settings** | Apps to skip, which AI models to use, and the history of recent runs. |

If your Mac is asleep or off at 21:00, the night job runs the next time you log in. The morning
job is checked every 10 minutes and runs once a day, the first time after 06:00 that you have used
the keyboard or mouse in the last 5 minutes. This keeps it out of the short background wakes macOS
does while the lid is closed. A failed morning run is tried again 10 minutes later, up to 3 times.
Each Claude request has a 10-minute limit and is tried 3 times when the connection drops.

## The overlay

A small see-through note floats above every window, on every Space, including full-screen Google
Meet. It never takes a click or keyboard focus. Clicks go to the window under it.

When you share your screen in Meet, share a tab or one window, not the whole screen. The overlay
asks macOS to keep it out of screen capture, but on macOS 15 and later Chrome and Meet may ignore
that. So with a whole-screen share, others can see it.

It shows up to three lists:

| List | What you see |
|---|---|
| **Use today** | Today's 5 new words, each with a short meaning. |
| **Not used yet** | Up to 5 words from the last 30 days that you have used fewer than 2 times. |
| **Avoid** | Your top 3 mistakes from the last 7 days, as what you said → the better version. |

An empty list is not shown. Between midnight and the first morning run, "Use today" is empty and
yesterday's words show under "Not used yet".

Press `Ctrl + Option + S` in any app to hide the overlay. It stays hidden after updates, restarts
and logins, until you press `Ctrl + Option + S` again.

If VoiceOver is on, `Ctrl + Option` is the VoiceOver key, so VoiceOver may take the shortcut first.

"Not used yet" updates only after the 21:00 night job imports your dictations. A word you use this
afternoon stays on the list until then.

## Tech stack

- **Runtime:** [Bun](https://bun.sh) 1.4 or later, with TypeScript in strict mode.
- **Database:** SQLite, through Bun's built-in `bun:sqlite`. It uses FTS5 for search.
- **Website:** `Bun.serve`, with pages built as HTML text on the server. It has one CSS file and
  one small script for the audio player. There is no framework and no build step.
- **Text analysis and daily words:** the Claude API (`@anthropic-ai/sdk`). The default model is
  Claude Opus, and you can change it in Settings.
- **Pronunciation:** the Gemini API, which works on the free tier. The Claude API does not accept
  audio, so Gemini handles the recordings.
- **Scheduling:** macOS `launchd`, which runs the night job, the morning job, the website and the
  overlay.
- **Overlay:** one Swift file in `overlay/`, built with `swiftc` from the Xcode Command Line Tools.
  There is no Xcode project.
- **Tests:** `bun test`, with about 770 tests that use fake Claude, fake Gemini and a fake Wispr
  database. No test calls a paid API.

The only runtime dependency is the Anthropic SDK.

## What you need

- A Mac. The app uses `launchd`, `osascript` notifications and Wispr Flow's Mac database path.
- [Wispr Flow](https://wisprflow.ai) for desktop, signed in and used for dictation.
- [Bun](https://bun.sh) 1.4 or later.
- The Xcode Command Line Tools, to build the overlay. Install them with `xcode-select --install`.
- An **Anthropic API key**, from <https://console.anthropic.com>. This one is paid: every night's
  text analysis and every morning's words use your Anthropic credits.
- A **Gemini API key**, from <https://aistudio.google.com/apikey>. The free tier is enough.

## Set up Wispr Flow

Speech Coach reads Wispr Flow's local history, so Wispr Flow must keep that history on your Mac.

1. Open Wispr Flow and go to **Settings → Data & Privacy**.
2. Set **Data Storage** to keep history on this device. This is the default. If you choose
   "auto-delete after 24 hours" or "never store", Speech Coach gets little or no data.
3. You can leave Wispr's own privacy mode (no storage on Wispr's servers) either way. It does not
   change the local history.

Nothing else is needed. Speech Coach finds the database at:

```
~/Library/Application Support/Wispr Flow/flow.sqlite
```

Good to know:

- Wispr deletes its own local recordings after about 14 days. Speech Coach does not keep copies.
  So pronunciation notes and the play button only work for recent dictations, and text-only
  mistakes stay forever.
- Wispr does not have to be open when the jobs run. It only has to have recorded your dictations
  before then.

## Install

```sh
git clone <this repo> speech-coach
cd speech-coach
bun install
```

### Store your API keys

The keys live in one file outside the repo, so they can never be committed by mistake:

```sh
mkdir -p ~/.config/speech-coach
touch ~/.config/speech-coach/env
chmod 600 ~/.config/speech-coach/env
```

Open `~/.config/speech-coach/env` in an editor and add:

```sh
ANTHROPIC_API_KEY=your-anthropic-key
GEMINI_API_KEY=your-gemini-key
```

Do not paste keys into the terminal or into any file inside the repo.

### Get the morning message on Slack (optional)

1. Open <https://api.slack.com/apps>. Pick an app you own, or click **Create New App → From
   scratch** and name it "Speech Coach".
2. Open **Incoming Webhooks** and switch it on.
3. Click **Add New Webhook**, choose your own name (your DM with yourself) and click **Allow**.
4. Copy the URL that starts with `https://hooks.slack.com/services/`. Treat it like a password.
5. Add one line to `~/.config/speech-coach/env`:

   ```sh
   SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
   ```

The next morning job sends the message. If Slack is down, the job tries 3 times and then gives up;
the words are still saved, and Settings shows the run with `"slack": "failed"`. The message quotes
your dictation, so the Slack workspace you pick stores those sentences. The links open only on the
Mac that runs Speech Coach.

### Check that it works

```sh
bun run check      # type check, Swift type check + all tests
bun run web        # start the website by hand, then open http://127.0.0.1:4777
                   # SPEECH_COACH_PORT=4790 bun run web  uses another port, for example beside the live site
```

### Start the background jobs

```sh
bun run setup:launchd
```

This writes four files to `~/Library/LaunchAgents/` and loads them. It also builds the overlay app
into `~/.local/share/speech-coach/bin/`. The build needs the Xcode Command Line Tools
(`xcode-select --install`). If the build fails, the other three jobs are still installed and the
overlay is not.

| Agent | When it runs |
|---|---|
| `local.speech-coach.nightly` | 21:00, and at login if it missed a run |
| `local.speech-coach.morning` | Every 10 minutes; runs once a day after 06:00 when you use the Mac |
| `local.speech-coach.web` | All the time, at <http://127.0.0.1:4777> |
| `local.speech-coach.overlay` | All the time, while you are logged in |

The first night job reads all your past Wispr history, so it can take 20 to 30 minutes.

If you move the repo folder or reinstall Bun, run `bun run setup:launchd` again. The agent files
hold the full paths. Run it again too after you change `overlay/SpeechCoachOverlay.swift`, to
rebuild the overlay.

### Stop or remove it

```sh
for a in nightly morning web overlay; do
  launchctl bootout gui/$(id -u)/local.speech-coach.$a
  rm ~/Library/LaunchAgents/local.speech-coach.$a.plist
done
rm -r ~/.local/share/speech-coach/bin
rm -f ~/.local/share/speech-coach/overlay.json ~/.local/share/speech-coach/overlay-hidden
```

To delete your coaching history as well, remove `~/.local/share/speech-coach/`.

## Where things are kept

| What | Where |
|---|---|
| API keys and the optional Slack webhook URL | `~/.config/speech-coach/env` |
| Your coaching data (dictation text, mistakes, lessons, words, settings, run history) | `~/.local/share/speech-coach/coach.sqlite` |
| What the overlay shows, rewritten by the night and morning jobs | `~/.local/share/speech-coach/overlay.json` |
| Whether the overlay is hidden (the file exists only while it is hidden) | `~/.local/share/speech-coach/overlay-hidden` |
| The built overlay app | `~/.local/share/speech-coach/bin/speech-coach-overlay` |
| Logs | `~/Library/Logs/speech-coach/` |
| Recordings | Not stored by Speech Coach. The website plays them straight from Wispr's database. |

To back up your history, copy `coach.sqlite`.

## How the repo is organised

```
speech-coach/
├── package.json        scripts: nightly, morning, web, setup:launchd, check
├── LICENSE             MIT
├── overlay/            the overlay app: one Swift file, built by setup:launchd
└── src/
    ├── cli/            entry points that launchd starts. They only connect the real parts.
    ├── jobs/           one night run and one morning run, the Slack message, the lock and the run history
    ├── pipeline/       the night steps: import, text analysis, audio analysis, lesson
    ├── clients/        the only code that calls Claude, Gemini and Slack
    ├── wispr/          the only code that opens Wispr's database, read-only
    ├── db/             Speech Coach's own database and settings
    ├── domain/         small pure rules: time zones, status values
    ├── audio/          turns WAV bytes into waveform peaks for the player
    ├── web/            the website: server, security checks, page layout, CSS, player script
    │   └── pages/      one file per tab
    ├── setup/          writes the launchd files
    └── testing/        fake Claude, fake Gemini and a fake Wispr database for tests
```

Coding rules the code follows:

- **Thin entry files.** `src/cli/` builds the real database, clients, logger and clock, and passes
  them to a function in `jobs/` or `web/`. Tests pass fakes instead.
- **Errors are values.** Functions that can fail return `Result` (`{ ok: true, value }` or
  `{ ok: false, error }`) instead of throwing.
- **One door to each outside system.** Only `src/wispr/source.ts` may open Wispr's database. A test
  scans the source and fails if any other file does, or if any code writes to Wispr.
- **Tests sit next to the code.** `today.ts` has `today.test.ts` beside it. Run them all with
  `bun run check`.

## Commands

| Command | What it does |
|---|---|
| `bun run check` | Type check, type check the Swift overlay, and run all tests |
| `bun run web` | Start the website by hand |
| `bun run nightly` | Run the night job now (uses your API credits) |
| `bun run morning` | Run the morning job now (uses your API credits) |
| `bun run setup:launchd` | Install or refresh the background jobs |

## Known limits

- Mac only.
- Wispr Flow's database format is not public. A Wispr update can change it. The night job checks
  the columns it needs and stops with a clear error if they change.
- Wispr sometimes cleans up your words before saving them, so some grammar slips never reach
  Speech Coach.
- Gemini's pronunciation notes are hints, not a verdict. They are sometimes wrong.
- The free Gemini tier has a daily limit. When the limit is hit, older recordings wait for later
  nights, and Wispr may delete them first.

## License

[MIT](LICENSE)
