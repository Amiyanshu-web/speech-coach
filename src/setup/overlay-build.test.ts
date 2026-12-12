import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
