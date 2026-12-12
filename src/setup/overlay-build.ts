import type { InstallDeps } from "./launchd";
import { err, ok, type Result } from "../result";

export const BUILD_HINT = "install the Command Line Tools with: xcode-select --install";

type BuildDeps = {
  repoDir: string;
  outPath: string;
  run: InstallDeps["run"];
  rename: (from: string, to: string) => void;
  mkdir: (dir: string) => void;
};

const message = (e: unknown, fallback: string): string => (e instanceof Error ? e.message : fallback);

// Compile to `<outPath>.new`, then rename over outPath so the running binary is never rewritten in place.
export const buildOverlay = ({ repoDir, outPath, run, rename, mkdir }: BuildDeps): Result<void> => {
  const tmp = `${outPath}.new`;
  try {
    mkdir(outPath.slice(0, outPath.lastIndexOf("/")));
  } catch (e) {
    return err(`overlay build failed: ${message(e, "mkdir failed")}`);
  }
  let res: ReturnType<InstallDeps["run"]>;
  try {
    res = run("xcrun", ["swiftc", "-swift-version", "5", "-O", `${repoDir}/overlay/SpeechCoachOverlay.swift`, "-o", tmp]);
  } catch (e) {
    return err(`overlay build failed: ${message(e, "xcrun failed")}; ${BUILD_HINT}`);
  }
  if (res.status !== 0) {
    const detail = (res.stderr ?? "").trim().slice(0, 300);
    return err(`overlay build failed: status ${res.status}${detail ? `: ${detail}` : ""}; ${BUILD_HINT}`);
  }
  try {
    rename(tmp, outPath);
  } catch (e) {
    return err(`overlay build failed: ${message(e, "rename failed")}`);
  }
  return ok(undefined);
};
