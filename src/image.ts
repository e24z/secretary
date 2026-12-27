// Builds the Dockerfile as secretary:<commit> where this copy's boxes run (convex/shared/boxes.ts): on Modal, by image.py, or on E2B. What has not changed is reused.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { defaultBuildLogger, Template } from "e2b";

const root = fileURLToPath(new URL("..", import.meta.url));
const run = (command: string, ...args: string[]) => execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();

// The commit, marked if anything here differs from it, new files included: boxes run what is in the repository.
const name = `secretary:${run("git", "rev-parse", "HEAD")}${run("git", "status", "--porcelain") ? "-dirty" : ""}`;
// Kept in Convex alone.
const get = (key: string) => process.env[key] ?? run("npx", "convex", "env", "get", key);
if (run("npx", "convex", "env", "list", "--names-only").split(/\s+/).includes("BOXES") && get("BOXES") === "modal")
  execFileSync("uv", ["run", "--script", "src/image.py", name], { cwd: root, stdio: "inherit", env: { ...process.env, MODAL_TOKEN_ID: get("MODAL_TOKEN_ID"), MODAL_TOKEN_SECRET: get("MODAL_TOKEN_SECRET") } });
else await Template.build(Template({ fileContextPath: root }).fromDockerfile(`${root}/Dockerfile`), name, {
  cpuCount: 2, memoryMB: 4096, onBuildLogs: defaultBuildLogger(),
  apiKey: get("E2B_API_KEY"),
});
console.log(`Built ${name}. Boxes use it once Convex knows: npx convex env set SECRETARY_IMAGE ${name}`);
