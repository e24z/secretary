// Sets a new copy up with what only its owner can give, which they do on one page of their own copy (convex/apply/connect.ts):
//
//   npm run setup -- GITHUB MODAL CHATGPT    prints the page's link to send them, then waits, and does this machine's part of each. With an API
//                                            key for the model, INFERENCE_API_KEY in place of CHATGPT; for E2B, E2B_API_KEY in place of MODAL
//   npm run setup                            goes on waiting for the same page, if that was cut short
//   ... setup.ts credential get              git asks this for a token when it pushes to their copy
//
//   GITHUB     finds the repository they installed their app on, puts this code there if it is new, and has git use the app from then on
//   MODAL      gets this copy a token for their Modal account, by a link they approve, and has it run its boxes there
//   CHATGPT    has Codex on this machine sign in by a code they enter (src/plan.ts)
//   the rest   are keys
//
// What it prints says what a thing is, not what to do: an agent takes its orders from the owner and AGENTS.md, not from a program's output.
// It never prints a key. They end up in the deployment's settings, which whoever runs this can read, as with any set by hand.
import { execFileSync, spawn } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { SignJWT } from "jose";
import { readAuth, send, setUp } from "./plan";

const root = fileURLToPath(new URL("..", import.meta.url));

// ---- GitHub ----

export interface App { id: number; slug: string; pem: string }
/** One call to GitHub as the app, or with its installation's token. */
async function github<T>(path: string, o: { app?: Pick<App, "id" | "pem">; token?: string; body?: object }): Promise<T> {
  const now = Math.floor(Date.now() / 1000);
  const bearer = o.token ?? await new SignJWT({}).setProtectedHeader({ alg: "RS256" }).setIssuer(String(o.app!.id)).setIssuedAt(now - 60).setExpirationTime(now + 540).sign(createPrivateKey(o.app!.pem));
  const r = await fetch(`https://api.github.com${path}`, { method: o.body ? "POST" : "GET", body: o.body && JSON.stringify(o.body), headers: { authorization: `Bearer ${bearer}`, accept: "application/vnd.github+json", "user-agent": "secretary" } });
  if (!r.ok) throw new Error(`GitHub ${r.status} on ${path}`);
  return r.json() as Promise<T>;
}
const token = async (app: Pick<App, "id" | "pem">, installation: number, scope: object = {}) => (await github<{ token: string }>(`/app/installations/${installation}/access_tokens`, { app, body: scope })).token;

/** Where the app is installed: null if nowhere yet, or what is wrong. `repo`: their copy, if it is known already. */
export async function installedOn(app: App, repo?: string): Promise<{ installation: number; repo: string } | { wrong: string } | null> {
  const [i] = await github<{ id: number }[]>("/app/installations", { app });
  if (!i) return null;
  const { repositories } = await github<{ repositories: { full_name: string; name: string }[] }>("/installation/repositories?per_page=100", { token: await token(app, i.id) });
  const names = repositories.map((r) => r.full_name), named = repositories.filter((r) => r.name === "secretary").map((r) => r.full_name);
  const found = repo ? names.find((n) => n.toLowerCase() === repo.toLowerCase()) : names.length === 1 ? names[0] : named.length === 1 ? named[0] : undefined;
  return found ? { installation: i.id, repo: found } : { wrong: repo ? `The app is not installed on ${repo}. Change that where you installed it.` : "The app can't tell which repository is for Secretary. Change its installation to that one alone." };
}

/** The settings an installed app becomes, the key last: Secretary uses the app once that is there. RESEARCH=off comes first, so that the
 * research agent, which needs the same app, does not start by itself. */
export const settings = (app: App, at: { installation: number; repo: string }, research: boolean): [string, string][] => [["REPO", at.repo], ...(research ? [] : [["RESEARCH", "off"] as [string, string]]),
  ["RESEARCHER_APP_ID", String(app.id)], ["RESEARCHER_INSTALLATION_ID", String(at.installation)],
  ["RESEARCHER_APP_KEY", createPrivateKey(app.pem).export({ type: "pkcs8", format: "pem" }) as string]];

/** Make this checkout theirs: `origin` is their copy, reached with the app's token, and their `main` is this commit if they have none. */
export function adopt(repo: string, dir = root, server = "https://github.com") {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const url = `${server}/${repo}.git`, remotes = git("remote").split("\n");
  if (!remotes.includes("origin")) git("remote", "add", "origin", url);
  else if (git("remote", "get-url", "origin") !== url) {
    if (!remotes.includes("upstream")) { git("remote", "rename", "origin", "upstream"); git("remote", "add", "origin", url); }
    else git("remote", "set-url", "origin", url);
  }
  const quoted = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`, helper = `!cd ${quoted(root)} && ${quoted(process.execPath)} --import tsx src/setup.ts credential`;
  git("config", "--replace-all", `credential.${server}/${repo}.git.helper`, ""); // instead of whatever else the machine has
  git("config", "--add", `credential.${server}/${repo}.git.helper`, helper);
  git("config", "credential.useHttpPath", "true");
  if (git("ls-remote", "origin")) return false;
  git("push", "-q", "-u", "origin", "HEAD:refs/heads/main");
  return true;
}

// ---- ChatGPT ----

/** The address and the code in what `codex login --device-auth` prints. */
export function deviceCode(printed: string) {
  const text = stripVTControlCharacters(printed), url = /https?:\/\/\S+\/device\b\S*/.exec(text)?.[0], code = /^\s*([A-Z0-9]{3,}-[A-Z0-9]{3,})\s*$/m.exec(text)?.[1];
  return url && code ? { url, code } : null;
}
const hasLogin = () => { try { return !!readAuth(); } catch { return false; } };
/** Sign Codex in. `show` is given the code. True once they have entered it. */
export const signIn = (show: (d: { url: string; code: string }) => void, extra: string[] = []) => new Promise<boolean>((ok) => {
  const codex = spawn("codex", ["login", "--device-auth", ...extra], { stdio: ["ignore", "pipe", "pipe"] });
  let printed = "", shown = false;
  const read = (d: Buffer) => { printed += d; const c = shown ? null : deviceCode(printed); if (c) { shown = true; show(c); } };
  codex.stdout.on("data", read); codex.stderr.on("data", read);
  codex.on("error", () => ok(false)).on("close", (exit) => { if (exit && !shown) console.error(stripVTControlCharacters(printed).slice(-500)); ok(exit === 0); });
});

// ---- Modal ----

/** The address, and the code if there is one, in what `modal token new` prints. */
export function modalLink(printed: string) {
  const text = stripVTControlCharacters(printed), url = /https:\/\/\S+(?=\s)/.exec(text)?.[0], code = /Enter this code:\s*(\S+)\s/.exec(text)?.[1];
  return url ? { url, ...(code ? { code } : {}) } : null;
}
/** Get a token for their account, by Modal's own program, which would keep it on this machine: it is given a file that is then deleted. Null if they didn't approve. */
export const modalToken = (show: (d: { url: string; code?: string }) => void, command = ["uv", "run", "--script", join(root, "src/modal_proxy.py")]) => new Promise<{ id: string; secret: string } | null>((ok) => {
  const dir = mkdtempSync(join(tmpdir(), "modal-")), file = join(dir, "modal.toml");
  const own = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("MODAL_TOKEN_")));
  const modal = spawn(command[0], [...command.slice(1), "token", "new"], { stdio: ["ignore", "pipe", "pipe"], // COLUMNS: it breaks lines, the address too; BROWSER: none on this machine
    env: { ...own, MODAL_CONFIG_PATH: file, MODAL_PROFILE: "secretary", COLUMNS: "1000", NO_COLOR: "1", BROWSER: "true" } });
  let printed = "", shown = false, waiting: NodeJS.Timeout | undefined;
  const say = () => { const l = shown ? null : modalLink(printed); if (l) { shown = true; show(l); } };
  const read = (d: Buffer) => { printed += d; clearTimeout(waiting); if (!shown) waiting = setTimeout(say, 1000); }; // the code comes after the address
  modal.stdout.on("data", read); modal.stderr.on("data", read);
  const end = setTimeout(() => modal.kill(), 20 * 60_000);
  const finish = (exit: number | null) => {
    clearTimeout(end); clearTimeout(waiting);
    let token = null;
    try {
      const kept = exit === 0 ? readFileSync(file, "utf8") : "", value = (k: string) => new RegExp(`^${k}\\s*=\\s*"([^"]+)"`, "m").exec(kept)?.[1], id = value("token_id"), secret = value("token_secret");
      if (id && secret) token = { id, secret };
    } catch { /* it kept none */ }
    rmSync(dir, { recursive: true, force: true });
    if (!token && !shown) console.error(stripVTControlCharacters(printed).slice(-500));
    ok(token);
  };
  modal.on("error", () => finish(1)).on("close", finish);
});

// ---- All of it ----

const convex = (args: string[], input = "") => execFileSync("npx", ["convex", ...args], { cwd: root, encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"] });
const run = (name: string, args: object = {}) => JSON.parse(convex(["run", name, JSON.stringify(args)]).trim() || "null"); // it prints nothing for null
const get = (name: string) => convex(["env", "get", name]).trim();
const set = (name: string, value: string) => { convex(["env", "set", name], value); };

async function credential() {
  const app = { id: Number(get("RESEARCHER_APP_ID")), pem: get("RESEARCHER_APP_KEY") };
  console.log(`username=x-access-token\npassword=${await token(app, Number(get("RESEARCHER_INSTALLATION_ID")), { repositories: [get("REPO").split("/")[1]], permissions: { contents: "write" } })}`);
}

async function main() {
  const wants = process.argv.slice(2), has = (program: string) => { try { execFileSync(program, ["--version"], { stdio: "ignore" }); return true; } catch { return false; } };
  for (const [what, program, how] of [["CHATGPT", "codex", "npm install -g @openai/codex"], ["MODAL", "uv", "https://docs.astral.sh/uv/getting-started/installation/"]])
    if (wants.includes(what) && !has(program)) { console.error(`${program} is not on this machine: ${how}`); process.exitCode = 1; return; }
  if (wants.length) console.log(`The owner's setup page, open until an hour after the last thing they do there:\n\n${run("shared/setup:open", { wants })}\n`);
  let last = "", signing = false, approving = false, left: string[] | undefined;
  const note = (text: string) => { if (text !== last) console.log(text); last = text; };
  for (;;) {
    const now: { wants: string[]; got: Record<string, string> } | null = run("shared/setup:entered");
    if (!(left = now ? now.wants : left)?.length) { if (left) { console.log("Everything is in. Now connect their agent: see AGENTS.md."); return; } }
    if (!now) { console.log(left ? `The page ended without ${left.join(", ")}. Open another for those.` : "There is no setup page open. Name what is still needed, such as: npm run setup -- GITHUB MODAL CHATGPT"); process.exitCode = 1; return; }
    for (const [what, value] of Object.entries(now.got)) try {
      const done = () => { run("shared/setup:moved", { what }); left = left!.filter((w) => w !== what); note(`${what} is done.`); };
      if (what === "GITHUB") {
        const names = convex(["env", "list", "--names-only"]).split(/\s+/), app: App = JSON.parse(value);
        const at = await installedOn(app, names.includes("REPO") ? get("REPO") : undefined);
        if (!at) { note("Their GitHub App is made, and waits for them to install it."); continue; }
        if ("wrong" in at) { if (last !== at.wrong) run("shared/setup:say", { what, note: at.wrong }); note(at.wrong); continue; }
        for (const [name, v] of settings(app, at, names.includes("RESEARCHER_APP_KEY"))) set(name, v);
        console.log(adopt(at.repo) ? `This code is now in ${at.repo}.` : `${at.repo} already has a main branch, so nothing was pushed to it.`);
        done();
      } else if (what === "CHATGPT") {
        if (hasLogin()) { setUp(); await send(); done(); continue; }
        if (signing) continue;
        signing = true;
        void signIn((d) => { run("shared/setup:say", { what, note: JSON.stringify(d) }); note("They have a code to enter in ChatGPT."); }).then((ok) => {
          signing = false;
          if (!ok) { run("shared/setup:say", { what, again: true }); note("The code ended, or was refused. They can get another on the page."); }
        });
      } else if (what === "MODAL") {
        if (approving) continue;
        approving = true;
        let linked = false;
        void modalToken((d) => { linked = true; run("shared/setup:say", { what, note: JSON.stringify(d) }); note("They have a link to approve in Modal."); }).then((token) => {
          if (!token) throw new Error(linked ? "the link ended, or was refused. They can get another on the page." : "no link came. Why is above. The page says so too, and has the button again.");
          const names = convex(["env", "list", "--names-only"]).split(/\s+/), moves = !names.includes("BOXES") || get("BOXES") !== "modal";
          // An image is where it was built, so one on E2B is of no use now. Nothing starts until there is one on Modal.
          if (moves && names.includes("SECRETARY_IMAGE")) convex(["env", "remove", "SECRETARY_IMAGE"]);
          set("MODAL_TOKEN_ID", token.id); set("MODAL_TOKEN_SECRET", token.secret); set("BOXES", "modal");
          done();
        }).catch((e) => { note(`MODAL: ${e.message}`); run("shared/setup:say", { what, again: true, ...(linked ? {} : { note: JSON.stringify({ failed: true }) }) }); }).finally(() => { approving = false; });
      } else { set(what, value); if (what === "E2B_API_KEY") set("BOXES", "e2b"); done(); }
    } catch (e) { // tried again, but for a sign-in, which they start
      note(`${what}: ${(e as Error).message}`);
      if (what === "CHATGPT" || what === "MODAL") run("shared/setup:say", { what, again: true });
    }
    await new Promise((ok) => setTimeout(ok, 4000));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await (process.argv[2] === "credential" ? process.argv[3] === "get" ? credential() : undefined : main());
