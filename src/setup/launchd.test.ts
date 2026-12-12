import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../config/paths";
import { err, ok, type Result } from "../result";
import {
  type Agent,
  BOOTSTRAP_ATTEMPTS,
  BOOTSTRAP_RETRY_MS,
  buildAgents,
  buildPlist,
  installAgents,
  OVERLAY_LABEL,
  setupAll,
} from "./launchd";

const BUN = "/opt/bun/bin/bun";
const REPO = "/work/speech-coach";
const paths = resolvePaths("/home/tester");
const agents = () => buildAgents({ bunPath: BUN, repoDir: REPO, paths });
const byLabel = (label: string) => {
  const agent = agents().find((a) => a.label === label);
  if (!agent) throw new Error(`missing agent ${label}`);
  return agent;
};
const CORE_LABELS = ["local.speech-coach.nightly", "local.speech-coach.morning", "local.speech-coach.web"];

// INV-9 snapshot: captured from the code before the overlay agent was added. Do not regenerate.
const NIGHTLY_XML = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>local.speech-coach.nightly</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/opt/bun/bin/bun</string>\n    <string>src/cli/nightly.ts</string>\n  </array>\n  <key>WorkingDirectory</key>\n  <string>/work/speech-coach</string>\n  <key>StandardOutPath</key>\n  <string>/home/tester/Library/Logs/speech-coach/local.speech-coach.nightly.out.log</string>\n  <key>StandardErrorPath</key>\n  <string>/home/tester/Library/Logs/speech-coach/local.speech-coach.nightly.err.log</string>\n  <key>StartCalendarInterval</key>\n  <dict>\n    <key>Hour</key>\n    <integer>21</integer>\n    <key>Minute</key>\n    <integer>0</integer>\n  </dict>\n  <key>RunAtLoad</key>\n  <true/>\n</dict>\n</plist>\n";
const MORNING_XML = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>local.speech-coach.morning</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/opt/bun/bin/bun</string>\n    <string>src/cli/morning.ts</string>\n  </array>\n  <key>WorkingDirectory</key>\n  <string>/work/speech-coach</string>\n  <key>StandardOutPath</key>\n  <string>/home/tester/Library/Logs/speech-coach/local.speech-coach.morning.out.log</string>\n  <key>StandardErrorPath</key>\n  <string>/home/tester/Library/Logs/speech-coach/local.speech-coach.morning.err.log</string>\n  <key>StartInterval</key>\n  <integer>600</integer>\n  <key>RunAtLoad</key>\n  <true/>\n</dict>\n</plist>\n";
const WEB_XML = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key>\n  <string>local.speech-coach.web</string>\n  <key>ProgramArguments</key>\n  <array>\n    <string>/opt/bun/bin/bun</string>\n    <string>src/cli/web.ts</string>\n  </array>\n  <key>WorkingDirectory</key>\n  <string>/work/speech-coach</string>\n  <key>StandardOutPath</key>\n  <string>/home/tester/Library/Logs/speech-coach/local.speech-coach.web.out.log</string>\n  <key>StandardErrorPath</key>\n  <string>/home/tester/Library/Logs/speech-coach/local.speech-coach.web.err.log</string>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>\n</dict>\n</plist>\n";

const base = {
  label: "local.test",
  programArguments: ["/bin/x", "a&b"],
  workingDirectory: "/wd",
  stdoutPath: "/o.log",
  stderrPath: "/e.log",
  runAtLoad: false,
};

describe("buildPlist", () => {
  test("escapes & in values", () => {
    const xml = buildPlist({ ...base, workingDirectory: "/Users/a&b/repo" });
    expect(xml).toContain("/Users/a&amp;b/repo");
    expect(xml).toContain("a&amp;b");
    expect(xml).not.toContain("a&b<");
  });

  test("omits optional keys when unset", () => {
    const xml = buildPlist(base);
    expect(xml).not.toContain("StartCalendarInterval");
    expect(xml).not.toContain("KeepAlive");
    expect(xml).not.toContain("ThrottleInterval");
    expect(xml).not.toContain("LimitLoadToSessionType");
  });

  test("writes LimitLoadToSessionType after ThrottleInterval when set", () => {
    const xml = buildPlist({ ...base, keepAlive: true, throttleInterval: 30, limitLoadToSessionType: "Aqua" });
    expect(xml).toContain(
      "  <key>ThrottleInterval</key>\n  <integer>30</integer>\n  <key>LimitLoadToSessionType</key>\n  <string>Aqua</string>\n</dict>",
    );
  });
});

describe("buildAgents", () => {
  test("nightly, morning and web XML is byte-identical to the snapshot from before the overlay (INV-9)", () => {
    const [nightly, morning, web] = agents();
    expect(nightly?.xml).toBe(NIGHTLY_XML);
    expect(morning?.xml).toBe(MORNING_XML);
    expect(web?.xml).toBe(WEB_XML);
  });

  test("returns the four labelled agents, overlay last, with plist paths", () => {
    const list = agents();
    expect(OVERLAY_LABEL).toBe("local.speech-coach.overlay");
    expect(list.map((a) => a.label)).toEqual([...CORE_LABELS, OVERLAY_LABEL]);
    for (const a of list) expect(a.path).toBe(`${paths.launchAgentsDir}/${a.label}.plist`);
  });

  test("each core plist has bunPath, CLI arg per agent, WorkingDirectory and log paths", () => {
    const cli = {
      "local.speech-coach.nightly": "src/cli/nightly.ts",
      "local.speech-coach.morning": "src/cli/morning.ts",
      "local.speech-coach.web": "src/cli/web.ts",
    };
    for (const label of CORE_LABELS) {
      const a = byLabel(label);
      expect(a.xml).toContain(`<string>${BUN}</string>`);
      expect(a.xml).toContain(`<string>${cli[a.label as keyof typeof cli]}</string>`);
      expect(a.xml).toContain(`<string>${REPO}</string>`);
      expect(a.xml).toContain(`<string>${paths.logDir}/${a.label}.out.log</string>`);
      expect(a.xml).toContain(`<string>${paths.logDir}/${a.label}.err.log</string>`);
      expect(a.xml).toContain(`<string>${a.label}</string>`);
    }
  });

  test("ProgramArguments lists bunPath first, then the CLI file", () => {
    const nightly = byLabel("local.speech-coach.nightly").xml;
    expect(nightly).toMatch(
      new RegExp(`<key>ProgramArguments</key>\\s*<array>\\s*<string>${BUN}</string>\\s*<string>src/cli/nightly.ts</string>\\s*</array>`),
    );
  });

  test("nightly runs at 21:00 and morning every 10 minutes with no calendar time", () => {
    const calendar = (h: number) =>
      new RegExp(`<key>StartCalendarInterval</key>\\s*<dict>\\s*<key>Hour</key>\\s*<integer>${h}</integer>\\s*<key>Minute</key>\\s*<integer>0</integer>\\s*</dict>`);
    expect(byLabel("local.speech-coach.nightly").xml).toMatch(calendar(21));
    const morning = byLabel("local.speech-coach.morning").xml;
    expect(morning).toMatch(/<key>StartInterval<\/key>\s*<integer>600<\/integer>/);
    expect(morning).not.toContain("StartCalendarInterval");
    expect(byLabel("local.speech-coach.nightly").xml).not.toContain("StartInterval</key>");
  });

  test("RunAtLoad is true for all four", () => {
    const list = agents();
    expect(list).toHaveLength(4);
    for (const a of list) expect(a.xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
  });

  test("overlay runs the built binary with feed and hidden-flag paths, kept alive in the Aqua session", () => {
    const overlay = byLabel(OVERLAY_LABEL);
    expect(overlay.path).toBe(`${paths.launchAgentsDir}/${OVERLAY_LABEL}.plist`);
    expect(overlay.xml).toBe(
      buildPlist({
        label: OVERLAY_LABEL,
        programArguments: [paths.overlayBin, paths.overlayFeed, paths.overlayHidden],
        workingDirectory: paths.dataDir,
        stdoutPath: `${paths.logDir}/${OVERLAY_LABEL}.out.log`,
        stderrPath: `${paths.logDir}/${OVERLAY_LABEL}.err.log`,
        runAtLoad: true,
        keepAlive: true,
        throttleInterval: 30,
        limitLoadToSessionType: "Aqua",
      }),
    );
    expect(overlay.xml).toMatch(
      new RegExp(
        `<key>ProgramArguments</key>\\s*<array>\\s*<string>${paths.overlayBin}</string>\\s*<string>${paths.overlayFeed}</string>\\s*<string>${paths.overlayHidden}</string>\\s*</array>`,
      ),
    );
    expect(overlay.xml).toMatch(/<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/);
    expect(overlay.xml).not.toContain(BUN);
    expect(overlay.xml).not.toContain(REPO);
  });

  test("web has KeepAlive and ThrottleInterval 30, others have neither", () => {
    const web = byLabel("local.speech-coach.web").xml;
    expect(web).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    expect(web).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>30<\/integer>/);
    expect(web).not.toContain("StartCalendarInterval");
    for (const label of ["local.speech-coach.nightly", "local.speech-coach.morning"]) {
      expect(byLabel(label).xml).not.toContain("KeepAlive");
    }
    for (const label of CORE_LABELS) expect(byLabel(label).xml).not.toContain("LimitLoadToSessionType");
  });

  test("a repo path with & is XML-escaped", () => {
    const [first] = buildAgents({ bunPath: BUN, repoDir: "/Users/a&b/repo", paths });
    expect(first?.xml).toContain("/Users/a&amp;b/repo");
  });
});

const plutil = Bun.spawnSync(["which", "plutil"]).exitCode === 0;

describe("plutil -lint", () => {
  test.skipIf(!plutil)("all four generated plists are valid", () => {
    const dir = mkdtempSync(join(tmpdir(), "launchd-test-"));
    try {
      const list = buildAgents({ bunPath: BUN, repoDir: "/Users/a&b/repo", paths });
      expect(list.map((a) => a.label)).toEqual([...CORE_LABELS, OVERLAY_LABEL]);
      for (const a of list) {
        const file = join(dir, `${a.label}.plist`);
        writeFileSync(file, a.xml);
        const res = Bun.spawnSync(["plutil", "-lint", file]);
        expect(res.exitCode).toBe(0);
        expect(readFileSync(file, "utf8")).toBe(a.xml);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const harness = (runStatus: (args: string[]) => number = () => 0) => {
  const writes: { path: string; content: string }[] = [];
  const dirs: string[] = [];
  const runs: { command: string; args: string[] }[] = [];
  const sleeps: number[] = [];
  return {
    writes,
    dirs,
    runs,
    sleeps,
    deps: {
      sleep: (ms: number) => {
        sleeps.push(ms);
      },
      writeFile: (path: string, content: string) => {
        writes.push({ path, content });
      },
      mkdir: (dir: string) => {
        dirs.push(dir);
      },
      run: (command: string, args: string[]) => {
        runs.push({ command, args });
        return { status: runStatus(args) };
      },
    },
  };
};

describe("installAgents", () => {
  test("makes the log dir, writes 4 plists, bootstraps each", () => {
    const h = harness();
    const result = installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps });
    expect(result.ok).toBe(true);
    expect(h.dirs).toContain(paths.logDir);
    expect(h.writes.map((w) => w.path)).toEqual(agents().map((a) => a.path));
    expect(h.writes.every((w) => w.path.startsWith(paths.launchAgentsDir))).toBe(true);
    const bootstraps = h.runs.filter((r) => r.args[0] === "bootstrap");
    expect(bootstraps).toHaveLength(4);
    for (const [i, a] of agents().entries()) {
      expect(bootstraps[i]).toEqual({ command: "launchctl", args: ["bootstrap", "gui/501", a.path] });
    }
    expect(h.runs.filter((r) => r.args[0] === "bootout").map((r) => r.args)).toEqual(
      agents().map((a) => ["bootout", `gui/501/${a.label}`]),
    );
  });

  test("each agent's bootout runs before its bootstrap", () => {
    const h = harness();
    installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps });
    for (const a of agents()) {
      const out = h.runs.findIndex((r) => r.args[0] === "bootout" && r.args[1] === `gui/501/${a.label}`);
      const boot = h.runs.findIndex((r) => r.args[0] === "bootstrap" && r.args[2] === a.path);
      expect(out).toBeGreaterThanOrEqual(0);
      expect(out).toBeLessThan(boot);
    }
  });

  test("a failing bootout is ignored", () => {
    const h = harness((args) => (args[0] === "bootout" ? 3 : 0));
    const result = installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps });
    expect(result.ok).toBe(true);
    expect(h.runs.filter((r) => r.args[0] === "bootstrap")).toHaveLength(4);
  });

  test("a bootstrap that always fails returns err after 5 attempts on the first agent", () => {
    const h = harness((args) => (args[0] === "bootstrap" ? 5 : 0));
    const result = installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps });
    expect(result.ok).toBe(false);
    expect(h.runs.filter((r) => r.args[0] === "bootstrap").map((r) => r.args[2])).toEqual(
      Array(BOOTSTRAP_ATTEMPTS).fill(agents()[0]!.path),
    );
    expect(h.sleeps).toEqual(Array(BOOTSTRAP_ATTEMPTS - 1).fill(BOOTSTRAP_RETRY_MS));
  });

  test("a bootstrap that fails twice while the old service unloads is retried and succeeds", () => {
    let failures = 2;
    const h = harness((args) => (args[0] === "bootstrap" && failures-- > 0 ? 5 : 0));
    const result = installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps });
    expect(result.ok).toBe(true);
    expect(h.runs.filter((r) => r.args[0] === "bootstrap")).toHaveLength(6);
    expect(h.sleeps).toEqual([BOOTSTRAP_RETRY_MS, BOOTSTRAP_RETRY_MS]);
  });

  test("no sleep when every bootstrap succeeds at once", () => {
    const h = harness();
    installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps });
    expect(h.sleeps).toEqual([]);
  });

  test("a throwing writeFile or mkdir returns err", () => {
    const h = harness();
    const boom = () => {
      throw new Error("boom");
    };
    const base = { agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps };
    expect(installAgents({ ...base, writeFile: boom }).ok).toBe(false);
    expect(installAgents({ ...base, mkdir: boom }).ok).toBe(false);
  });

  test("mkdir also covers the plist directory", () => {
    const h = harness();
    installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps });
    expect(h.dirs).toContain(paths.launchAgentsDir);
  });

  test("bootstrap err includes trimmed stderr cut to 300 chars", () => {
    const h = harness();
    const run = (_c: string, args: string[]) =>
      args[0] === "bootstrap" ? { status: 5, stderr: `  ${"x".repeat(400)}  ` } : { status: 0 };
    const result = installAgents({ agents: agents(), logDir: paths.logDir, uid: 501, ...h.deps, run });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("x".repeat(300));
      expect(result.error).not.toContain("x".repeat(301));
    }
  });
});

const setupHarness = ({
  installFails = () => undefined,
  buildResult = ok(undefined),
}: {
  installFails?: (labels: string[]) => string | undefined;
  buildResult?: Result<void>;
} = {}) => {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      agents: agents(),
      install: (list: Agent[]): Result<void> => {
        const labels = list.map((a) => a.label);
        calls.push(["install", ...labels]);
        const failure = installFails(labels);
        return failure ? err(failure) : ok(undefined);
      },
      buildOverlay: (): Result<void> => {
        calls.push(["build"]);
        return buildResult;
      },
    },
  };
};

describe("setupAll", () => {
  test("installs the three core agents, then builds, then installs the overlay, and returns 4", () => {
    const h = setupHarness();
    const result = setupAll(h.deps);
    expect(result).toEqual(ok(4));
    expect(h.calls).toEqual([["install", ...CORE_LABELS], ["build"], ["install", OVERLAY_LABEL]]);
  });

  test("a failing core install returns its err and never builds or installs the overlay", () => {
    const h = setupHarness({ installFails: (labels) => (labels.includes("local.speech-coach.web") ? "core boom" : undefined) });
    const result = setupAll(h.deps);
    expect(result).toEqual(err("core boom"));
    expect(h.calls).toEqual([["install", ...CORE_LABELS]]);
  });

  test("a failing build keeps the core installed, installs no overlay, and says so", () => {
    const h = setupHarness({ buildResult: err("overlay build failed: status 1") });
    const result = setupAll(h.deps);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("overlay build failed: status 1");
      expect(result.error).toContain("the nightly, morning and web launch agents are installed; the overlay is not");
    }
    expect(h.calls).toEqual([["install", ...CORE_LABELS], ["build"]]);
  });

  test("a failing overlay install returns its err after the core install and the build", () => {
    const h = setupHarness({ installFails: (labels) => (labels.includes(OVERLAY_LABEL) ? "overlay boom" : undefined) });
    const result = setupAll(h.deps);
    expect(result).toEqual(err("overlay boom"));
    expect(h.calls).toEqual([["install", ...CORE_LABELS], ["build"], ["install", OVERLAY_LABEL]]);
  });
});
