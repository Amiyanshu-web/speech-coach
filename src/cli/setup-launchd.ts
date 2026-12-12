import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { resolvePaths } from "../config/paths";
import { buildAgents, installAgents, setupAll } from "../setup/launchd";
import { buildOverlay } from "../setup/overlay-build";

const bunPath = process.execPath;
if (!bunPath.startsWith("/")) {
  console.error("bun path is not absolute");
  process.exit(1);
}
if (!process.getuid) {
  console.error("cannot read the user id on this platform");
  process.exit(1);
}
const uid = process.getuid();
const paths = resolvePaths(homedir());
const repoDir = resolve(import.meta.dir, "../..");
const mkdir = (dir: string) => mkdirSync(dir, { recursive: true });
const run = (command: string, args: string[]) => {
  const res = Bun.spawnSync([command, ...args]);
  return { status: res.exitCode, stderr: res.stderr.toString() };
};
const result = setupAll({
  agents: buildAgents({ bunPath, repoDir, paths }),
  buildOverlay: () => buildOverlay({ repoDir, outPath: paths.overlayBin, run, rename: renameSync, mkdir }),
  install: (agents) =>
    installAgents({
      agents,
      logDir: paths.logDir,
      writeFile: (path, content) => writeFileSync(path, content),
      mkdir,
      run,
      uid,
      sleep: (ms) => Bun.sleepSync(ms),
    }),
});
if (!result.ok) {
  console.error(result.error);
  process.exit(1);
}
console.log(`installed ${result.value} launch agents`);
