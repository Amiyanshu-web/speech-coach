import { spawnSync } from "node:child_process";

type Spawn = (command: string, args: string[]) => { status: number | null; stdout: string };

const defaultSpawn: Spawn = (command, args) => {
  const r = spawnSync(command, args, { encoding: "utf8" });
  return { status: r.status, stdout: r.stdout ?? "" };
};

// macOS keeps the time since the last keyboard or mouse input, in nanoseconds, on the IOHIDSystem entry.
export const parseIdleSeconds = (ioreg: string): number | null => {
  const m = /"HIDIdleTime" = (\d+)/.exec(ioreg);
  return m ? Number(m[1]) / 1e9 : null;
};

export const ACTIVE_WITHIN_SECONDS = 300;

// True when a person used the keyboard or mouse in the last 5 minutes, so the Mac is fully awake and
// not in a background dark wake. When the idle time cannot be read, it says true so the job is not blocked.
export const isUserActive = (spawn: Spawn = defaultSpawn): boolean => {
  try {
    const r = spawn("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
    const idle = r.status === 0 ? parseIdleSeconds(r.stdout) : null;
    return idle === null || idle < ACTIVE_WITHIN_SECONDS;
  } catch {
    return true;
  }
};
