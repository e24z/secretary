// `npm run connect`: what the owner needs to let an agent in, with nothing secret for longer than 15 minutes (convex/apply/signin.ts).
// `npm run connect -- '<address>'`: the agent is you, and this is the address your own sign-in would open: show its question on the setup page the owner
// has open (convex/apply/connect.ts), so that they answer it there.
import { execFileSync } from "node:child_process";

const convex = (name: string, args: object = {}) => JSON.parse(execFileSync("npx", ["convex", "run", name, JSON.stringify(args)], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
const code = () => `The page asks for a code. This one lets in one agent, within 15 minutes:\n  ${convex("apply/signin:code")}`;
const given = process.argv[2];
if (!given) console.log(`Give the agent this address:\n  ${convex("apply/mcp:address")}\n\nIt opens a page. ${code()}`);
else {
  // The sign-in's own address leads to the page's by a redirect, which has the request in it.
  const to = given.includes("/connect?") ? given : (await fetch(given, { redirect: "manual" })).headers.get("location") ?? "";
  const request = URL.canParse(to) ? new URL(to).searchParams.get("request") : null;
  if (!request) { console.error("That is not an address your sign-in to Secretary would open."); process.exitCode = 1; }
  else if (convex("shared/setup:waiting", { request })) console.log("The question is on their setup page now. It waits for 10 minutes from when your sign-in began.");
  else console.log(`They have no setup page open, so give them this link:\n  ${to}\n\n${code()}`);
}
