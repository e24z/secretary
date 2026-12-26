// The owner's ChatGPT plan, from the machine Codex is signed in on: a Mac, or Linux such as an agent's own VM. It sends Secretary
// (convex/shared/quota.ts) the present Codex access token, for model calls. Where the model is reached another way, it sends what CodexBar says is used
// of the plan, which with a Codex login the model says itself.
//
//   npm run plan                    set it up: makes a key that can only send these, and prints what to do next
//   npm run plan -- --quota-only    the same, for readings alone, where the model is reached another way
//   ... plan.ts send                send both now. For a timer; it runs no model
//   ... plan.ts hook                the same with the reading on stdin. For CodexBar's Mac app, which runs this after it refreshes:
//                                   https://github.com/steipete/CodexBar/blob/main/docs/configuration.md#external-event-hooks
//
// Codex alone renews its login: a login renewed by two programs ends for both. This asks it to (`renew`), and never sends the token that
// renews. It is started with Node alone, so it uses nothing but Node. A reading does not say whose account it is.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const file = join(homedir(), ".config", "secretary", "plan.json");
interface Settings { url: string; key: string; login: boolean; env: Record<string, string> } // env: where codex, its login and codexbar are, which a timer would not know

function made(at: string, given: [used: any, minutes: any, resetsAt: any][]) {
  const windows = given.filter((w) => w.every((x) => x !== undefined && x !== null))
    .map(([used, minutes, resetsAt]) => ({ used: Math.min(100, Math.max(0, used)), minutes, resetsAt: Date.parse(resetsAt) }));
  return windows.length ? { at: Date.parse(at), windows } : null;
}

/** The reading in one of CodexBar's events, or null if it is about something else. An event gives what is used as 0 to 1. */
export function fromEvent(e: any) {
  if (e?.event !== "usage_updated" || e.provider !== "codex") return null;
  const percent = (x: any) => typeof x === "number" ? x * 100 : x;
  return made(e.timestamp, [[percent(e.usagePercent), e.windowMinutes, e.resetAt], [percent(e.secondaryUsagePercent), e.secondaryWindowMinutes, e.secondaryResetAt]]);
}

/** The reading in what `codexbar usage --format json` prints, which gives it as 0 to 100. */
export function fromUsage(printed: any) {
  const usage = [printed].flat().find((p) => p?.provider === "codex")?.usage;
  return usage ? made(usage.updatedAt, [usage.primary, usage.secondary].map((w) => [w?.usedPercent, w?.windowMinutes, w?.resetsAt])) : null;
}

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

export function setUp(login: boolean) {
  const convex = (args: string[], input?: string) => execFileSync("npx", ["convex", ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"] });
  if (login) readAuth(); // or say what is missing
  const key = randomBytes(32).toString("hex"), url = JSON.parse(convex(["run", "shared/quota:address"]));
  convex(["env", "set", "PLAN_KEY"], key);
  if (login) convex(["run", "shared/codex:use"]);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ url, key, login, env: { PATH: process.env.PATH ?? "", ...(process.env.CODEX_HOME ? { CODEX_HOME: process.env.CODEX_HOME } : {}) } } satisfies Settings), { mode: 0o600 });
  const command = [process.execPath, fileURLToPath(import.meta.url)];
  const hook = { id: "secretary", enabled: true, event: "usage_updated", provider: "codex", executable: command[0], arguments: [command[1], "hook"], timeoutSeconds: 60 };
  console.log(`Run this now, and keep it running, ${login ? "at least once an hour" : "about every 10 minutes"}, by whatever means suit this machine but a model:\n\n${command.join(" ")} send` + (login ? "" :
    `\n\nOnly if CodexBar here is the Mac app without its command line, add this too, to hooks.events in its config, and set hooks.enabled to true:\n\n${JSON.stringify(hook, null, 2)}`));
}

function reading(env: NodeJS.ProcessEnv) {
  let printed: string;
  try { printed = execFileSync("codexbar", ["usage", "--provider", "codex", "--source", "oauth", "--format", "json"], { encoding: "utf8", timeout: 60_000, env, stdio: ["ignore", "pipe", "inherit"] }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error("CodexBar gave no reading"); } // it need not be there
  const r = fromUsage(JSON.parse(printed));
  if (!r) throw new Error("CodexBar gave no reading of Codex");
  return r;
}

export async function send(from: "send" | "hook") {
  const { url, key, login: wanted, env: kept }: Settings = JSON.parse(readFileSync(file, "utf8")), env = { ...process.env, ...kept };
  const failed: string[] = [], attempt = async <T>(f: () => T | Promise<T>) => { try { return await f(); } catch (e) { failed.push((e as Error).message); return null; } };
  const login = wanted ? await attempt(() => present(env)) : null; // first, as CodexBar reads the same login
  const read = await attempt(() => from === "hook" ? fromEvent(JSON.parse(readFileSync(0, "utf8"))) : reading(env));
  if (login || read) {
    const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ ...read, ...(login ? { login } : {}) }) });
    if (!res.ok) throw new Error(`Secretary answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const said = [...(login ? [`the login, good until ${new Date(login.until).toISOString()}`] : []), ...(read ? read.windows.map((w) => `${Math.round(w.used)}% of ${w.minutes / 60} hours used`) : [])];
    console.log(`Sent: ${said.join(", ")}`);
  }
  if (failed.length) throw new Error(failed.join(". "));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2];
  try { await (what === "send" || what === "hook" ? send(what) : setUp(what !== "--quota-only")); }
  catch (e) { console.error((e as Error).message); process.exitCode = 1; } // never the stack: it could quote a file that holds a token
}
