// CodexBar's readings of a ChatGPT plan, sent to Secretary (convex/shared/quota.ts). It runs wherever CodexBar and Node do, a Mac or Linux.
//
//   npm run quota    set it up: makes a key that can only send readings, and prints what to do next
//   ... quota.ts read    ask CodexBar's command line now, and send what it says. For a timer: Linux, or a Mac without the app
//   ... quota.ts hook    send the event on stdin. For the Mac app, which runs this after it refreshes:
//                        https://github.com/steipete/CodexBar/blob/main/docs/configuration.md#external-event-hooks
//
// It is started with Node alone, so it uses nothing but Node. It sends what is used of each window, and not whose account it is.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const file = join(homedir(), ".config", "secretary", "quota.json");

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

function setUp() {
  const convex = (args: string[], input?: string) => execFileSync("npx", ["convex", ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"] });
  const key = randomBytes(32).toString("hex"), url = JSON.parse(convex(["run", "shared/quota:address"]));
  convex(["env", "set", "QUOTA_KEY"], key);
  let codexbar = "";
  try { codexbar = execFileSync("which", ["codexbar"], { encoding: "utf8" }).trim(); } catch { /* the Mac app alone */ }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ url, key, codexbar }), { mode: 0o600 });
  const command = [process.execPath, fileURLToPath(import.meta.url)];
  const hook = { id: "secretary", enabled: true, event: "usage_updated", provider: "codex", executable: command[0], arguments: [command[1], "hook"], timeoutSeconds: 30 };
  console.log(`With CodexBar's command line: run this every 10 minutes, from a timer of the system's.\n\n${command.join(" ")} read\n\n` +
    `With the Mac app instead: add this to hooks.events in CodexBar's config, and set hooks.enabled to true.\n\n${JSON.stringify(hook, null, 2)}`);
}

async function send(from: "read" | "hook") {
  const { url, key, codexbar } = JSON.parse(readFileSync(file, "utf8"));
  const r = from === "hook" ? fromEvent(JSON.parse(readFileSync(0, "utf8")))
    : fromUsage(JSON.parse(execFileSync(codexbar || "codexbar", ["usage", "--provider", "codex", "--source", "oauth", "--format", "json"], { encoding: "utf8", timeout: 60_000 })));
  if (!r) { if (from === "hook") return; throw new Error("CodexBar gave no reading of Codex: is Codex signed in with ChatGPT here?"); }
  const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(r) });
  if (!res.ok) throw new Error(`Secretary answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  console.log(`Sent: ${r.windows.map((w) => `${Math.round(w.used)}% of ${w.minutes / 60} hours used`).join(", ")}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const what = process.argv[2];
  await (what === "read" || what === "hook" ? send(what) : setUp());
}
