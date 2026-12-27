// How a box starts the researcher's code. As the user `agent`, with only the environment given here, so it
// cannot read the box's secrets, which root holds. The model's key is not in the box at all, and what the box may reach
// is not decided here: both are the network rules of Modal or E2B (convex/shared/boxes.ts).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

// The certificates a box trusts, Modal's or E2B's among them, so that it can add the key to requests to the model.
const PASSED = ["PATH", "INFERENCE_BASE_URL", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE"];

/** Run a TypeScript program as the researcher's code, in a folder that becomes its own. (AGENT_USER is unset in tests.) */
export function asAgent(program: string, cwd: string, env: Record<string, string>): ChildProcess {
  const user = process.env.AGENT_USER;
  const passed = PASSED.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []));
  const clean: Record<string, string> = { HOME: cwd, INFERENCE_API_KEY: "added-on-the-way-out", ...Object.fromEntries(passed), ...env };
  const node = [process.execPath, "--import", new URL(import.meta.resolve("tsx")).pathname, program];
  if (!user) return spawn(node[0], node.slice(1), { cwd, env: clean, stdio: ["ignore", "pipe", "pipe"] });
  spawnSync("chown", ["-R", user, cwd]);
  const vars = Object.entries(clean).map(([k, v]) => `${k}=${v}`);
  return spawn("runuser", ["-u", user, "--", "/usr/bin/env", "-i", ...vars, ...node], { cwd, stdio: ["ignore", "pipe", "pipe"] });
}
