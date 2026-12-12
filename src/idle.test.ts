import { describe, expect, test } from "bun:test";
import { isUserActive, parseIdleSeconds } from "./idle";

const ioreg = (ns: string) => `+-o IOHIDSystem  <class IOHIDSystem>\n    | |     "HIDIdleTime" = ${ns}\n`;

describe("parseIdleSeconds", () => {
  test("reads HIDIdleTime in nanoseconds as seconds", () => {
    expect(parseIdleSeconds(ioreg("78978563833"))).toBeCloseTo(78.98, 2);
  });

  test("returns null when the key is missing", () => {
    expect(parseIdleSeconds("no such key")).toBeNull();
  });
});

describe("isUserActive", () => {
  const spawnWith = (stdout: string, status = 0) => () => ({ status, stdout });

  test("true when the last input was under 5 minutes ago, false at 5 minutes or more", () => {
    expect(isUserActive(spawnWith(ioreg(String(299 * 1e9))))).toBe(true);
    expect(isUserActive(spawnWith(ioreg(String(300 * 1e9))))).toBe(false);
  });

  test("true when ioreg fails, prints no idle time or throws, so the job is never blocked by the check", () => {
    expect(isUserActive(spawnWith("", 1))).toBe(true);
    expect(isUserActive(spawnWith("nothing"))).toBe(true);
    expect(
      isUserActive(() => {
        throw new Error("no ioreg");
      }),
    ).toBe(true);
  });

  test("asks ioreg for the IOHIDSystem class", () => {
    const calls: string[][] = [];
    isUserActive((command, args) => {
      calls.push([command, ...args]);
      return { status: 0, stdout: ioreg("1") };
    });
    expect(calls).toEqual([["ioreg", "-c", "IOHIDSystem", "-d", "4"]]);
  });
});
