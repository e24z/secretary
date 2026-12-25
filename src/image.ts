// Builds the Dockerfile on E2B as secretary:<commit>, where convex/shared/boxes.ts finds it. What has not changed is reused.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultBuildLogger, Template } from "e2b";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = (command: string, ...args: string[]) => execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();

// The commit, marked if anything here differs from it, new files included: boxes run what is in the repository.
const name = `secretary:${run("git", "rev-parse", "HEAD")}${run("git", "status", "--porcelain") ? "-dirty" : ""}`;
await Template.build(Template({ fileContextPath: root }).fromDockerfile(`${root}/Dockerfile`), name, {
  cpuCount: 2, memoryMB: 4096, onBuildLogs: defaultBuildLogger(),
  apiKey: process.env.E2B_API_KEY ?? run("npx", "convex", "env", "get", "E2B_API_KEY"), // kept in Convex alone
});
console.log(`Built ${name}. Boxes use it once Convex knows: npx convex env set SECRETARY_IMAGE ${name}`);
