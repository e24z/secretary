// `npm run connect`: what the owner needs to let an agent in, with nothing secret for longer than 15 minutes (convex/apply/signin.ts).
import { execFileSync } from "node:child_process";

const convex = (name: string) => JSON.parse(execFileSync("npx", ["convex", "run", name], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })) as string;
console.log(`Give the agent this address:\n  ${convex("apply/mcp:address")}\n\nThe page it opens asks for a code. This one lets in one agent, within 15 minutes:\n  ${convex("apply/signin:code")}`);
