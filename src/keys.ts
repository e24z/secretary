// The keys only the owner can get, without a terminal or the chat (convex/shared/setup.ts):
//
//   npm run keys -- E2B_API_KEY GITHUB    prints a link to send them, then waits and puts what they enter where it belongs
//   npm run keys                          goes on waiting for the same link, if that was cut short
//
// It never prints a key. They end up in the deployment's settings, which whoever runs this can read, as with any set by hand.
import { execFileSync } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { fileURLToPath } from "node:url";
import { SignJWT } from "jose";

export interface App { id: number; slug: string; pem: string }
/** The number of the app's installation on the repository, once there is one. */
export async function installation(app: App, repo: string, get: typeof fetch = fetch): Promise<number | null> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await new SignJWT({}).setProtectedHeader({ alg: "RS256" }).setIssuer(String(app.id)).setIssuedAt(now - 60).setExpirationTime(now + 540).sign(createPrivateKey(app.pem));
  const r = await get(`https://api.github.com/repos/${repo}/installation`, { headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "user-agent": "secretary" } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub ${r.status} on the app's installation`);
  return ((await r.json()) as { id: number }).id;
}
/** The settings an installed app becomes, the key last: Secretary uses the app once that is there. RESEARCH=off comes first, so that the
 * research agent, which needs the same app, does not start by itself. */
export const settings = (app: App, installed: number, research: boolean): [string, string][] => [...(research ? [] : [["RESEARCH", "off"] as [string, string]]),
  ["RESEARCHER_APP_ID", String(app.id)], ["RESEARCHER_INSTALLATION_ID", String(installed)],
  ["RESEARCHER_APP_KEY", createPrivateKey(app.pem).export({ type: "pkcs8", format: "pem" }) as string]];

async function main() {
  const convex = (args: string[], input = "") => execFileSync("npx", ["convex", ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "inherit"] });
  const run = (name: string, args: object = {}) => JSON.parse(convex(["run", name, JSON.stringify(args)]));
  const set = (name: string, value: string) => { convex(["env", "set", name], value); };
  const wants = process.argv.slice(2);
  if (wants.length) console.log(`Send them this link. It works for an hour:\n\n${run("shared/setup:open", { wants })}\n`);
  let repo: string | undefined, research = false, told = "", left = wants;
  for (;;) {
    const now: { wants: string[]; got: Record<string, string> } | null = run("shared/setup:entered");
    if (!now) { console.log(told && !left.length ? "That is all." : left.length ? `The link ended without ${left.join(", ")}. Open another for what is missing.` : "There is no link open. Name what is needed, such as: npm run keys -- E2B_API_KEY GITHUB"); return; }
    left = now.wants;
    for (const [what, value] of Object.entries(now.got)) {
      if (what === "GITHUB") {
        if (!repo) { repo = convex(["env", "get", "REPO"]).trim(); research = convex(["env", "list", "--names-only"]).split(/\s+/).includes("RESEARCHER_APP_KEY"); }
        const app: App = JSON.parse(value), installed = await installation(app, repo);
        if (!installed) { if (told !== what) console.log(`The app is made, and waits to be installed on ${repo}: https://github.com/apps/${app.slug}/installations/new`); told = what; continue; }
        for (const [name, v] of settings(app, installed, research)) set(name, v);
      } else set(what, value);
      run("shared/setup:moved", { what });
      left = left.filter((w) => w !== what);
      told = `${what} is set.`;
      console.log(told);
    }
    await new Promise((ok) => setTimeout(ok, 4000));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
