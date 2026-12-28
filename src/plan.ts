// The owner's ChatGPT plan, from the machine Codex is signed in on: a Mac, or Linux such as an agent's own VM. It sends Secretary
// (convex/shared/quota.ts) the present Codex access token, for model calls.
//
//   npm run plan        set it up: makes a key that can only send this, and prints what to do next
//   ... plan.ts send    send it now. For a timer; it runs no model
//
// Codex alone renews its login: a login renewed by two programs ends for both. This asks it to (`renew`), and never sends the token that
// renews. It is started with Node alone, so it uses nothing but Node.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const file = join(homedir(), ".config", "secretary", "plan.json");
interface Settings { url: string; key: string; env: Record<string, string> } // env: where codex and its login are, which a timer would not know

/** The login in Codex's own file, without the token that renews it. */
export function fromAuth(auth: any) {
  const access = auth?.tokens?.access_token, claims = typeof access === "string" ? JSON.parse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString() || "{}") : {};
  const account = auth?.tokens?.account_id ?? claims["https://api.openai.com/auth"]?.chatgpt_account_id;
  if (!account || typeof claims.exp !== "number") throw new Error("Codex is not signed in with ChatGPT here: codex login --device-auth");
  return { access: access as string, account: account as string, until: claims.exp * 1000 };
}
export function readAuth(env: NodeJS.ProcessEnv = process.env) {
  const at = join(env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json");
  let text: string;
  try { text = readFileSync(at, "utf8"); } catch { throw new Error(`There is no ${at}. Put cli_auth_credentials_store = "file" in config.toml beside it, then: codex login --device-auth`); }
  let auth: unknown;
  try { auth = JSON.parse(text); } catch { throw new Error(`${at} is being written, or is not JSON`); } // JSON.parse would quote it
  return fromAuth(auth);
}

const AHEAD = 70 * 60_000; // a box lasts an hour
/** Have Codex renew its login, over the protocol its own apps use. It answers once it has, or has failed to, and calls no model. */
const renew = (env: NodeJS.ProcessEnv) => new Promise<void>((ok) => {
  const codex = spawn("codex", ["app-server"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const timer = setTimeout(() => codex.kill(), 45_000), say = (o: object) => codex.stdin.write(JSON.stringify(o) + "\n");
  codex.on("error", () => {}).on("close", () => { clearTimeout(timer); ok(); });
  codex.stdin.on("error", () => {});
  createInterface({ input: codex.stdout }).on("line", (line) => { try { if (JSON.parse(line).id === 2) codex.kill(); } catch { /* not for us */ } });
  say({ id: 1, method: "initialize", params: { clientInfo: { name: "secretary", version: "1" } } });
  say({ method: "initialized" });
  say({ id: 2, method: "account/read", params: { refreshToken: true } });
});
async function present(env: NodeJS.ProcessEnv) {
  let now = readAuth(env);
  if (now.until < Date.now() + AHEAD) { await renew(env); now = readAuth(env); }
  if (now.until < Date.now() + 60_000) throw new Error("Codex could not renew its login. If this goes on, sign in again: codex login --device-auth");
  return now;
}

export function setUp() {
  const convex = (args: string[], input?: string) => execFileSync("npx", ["convex", ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"] });
  readAuth(); // or say what is missing
  const key = randomBytes(32).toString("hex"), url = JSON.parse(convex(["run", "shared/quota:address"]));
  convex(["env", "set", "PLAN_KEY"], key);
  convex(["run", "shared/codex:use"]);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ url, key, env: { PATH: process.env.PATH ?? "", ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}) } } satisfies Settings), { mode: 0o600 });
  console.log(`The command that sends the login, for this machine to run at least once an hour (AGENTS.md, "Using a ChatGPT plan"):\n\n${process.execPath} ${fileURLToPath(import.meta.url)} send`);
}

export async function send() {
  const { url, key, env: kept }: Settings = JSON.parse(readFileSync(file, "utf8")), login = await present({ ...process.env, ...kept });
  const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ login }) });
  if (!res.ok) throw new Error(`Secretary answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  console.log(`Sent: the login, good until ${new Date(login.until).toISOString()}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await (process.argv[2] === "send" ? send() : setUp()); }
  catch (e) { console.error((e as Error).message); process.exitCode = 1; } // never the stack: it could quote a file that holds a token
}
