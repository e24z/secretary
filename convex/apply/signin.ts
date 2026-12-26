// How the owner's agent gets in. It is given /mcp and nothing secret; Convex's MCP component runs the sign-in (OAuth 2.1)
// that ChatGPT, Claude and Codex know how to do, and keeps only hashes of what it hands out. The one step that is ours is
// saying yes: a page (/connect, in connect.ts) where the owner proves the copy is theirs, with MCP_KEY or
// with a one-time code (`npm run connect`), which can go through a chat: it lets in one agent, within 15 minutes, and is then worth nothing.
// A program that can send a header may instead use MCP_KEY itself as its bearer token.
// The component's own tool server is not used: it has no events (events.ts). `serve` in mcp.ts answers instead.
import { McpServer } from "@convex-dev/mcp";
import { components } from "../_generated/api";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, type ActionCtx } from "../shared/functions";
import { sha256 } from "../shared/lib";
import { randomToken } from "../shared/token";
import { serve } from "./mcp";

/** Who a connection is for: the holder of the present key. Changing MCP_KEY therefore disconnects every agent. */
const holder = async () => process.env.MCP_KEY ? `key_${await sha256(process.env.MCP_KEY)}` : null;

class SignIn extends McpServer {
  override async handleMcp(ctx: Parameters<McpServer["handleMcp"]>[0], req: Request) {
    const now = await holder();
    if (!now) return new Response(null, { status: 404 });
    const key = req.headers.get("authorization") === `Bearer ${process.env.MCP_KEY}`;
    if (key || (await this.authenticate(ctx, req))?.userId === now) return serve(ctx as unknown as ActionCtx, req);
    return Response.json({ error: "unauthorized" }, { status: 401, headers: { // where an agent learns how to sign in
      "www-authenticate": `Bearer resource_metadata="${this.siteUrl}/.well-known/oauth-protected-resource${this.path}"` } });
  }
}

export const signIn = new SignIn(components.mcp, {
  name: "secretary", title: "Secretary", version: "1.0.0", tools: {}, warnings: false, deviceFlow: false,
  get consentUrl() { return `${process.env.CONVEX_SITE_URL}/connect`; },
});

/** What an agent waiting for a yes says of itself, or null if there is none. Anyone can ask, under any name; `to` is where a yes would go. */
export async function asking(ctx: ActionCtx, requestId: string) {
  const r = await ctx.runQuery(components.mcp.oauth.getAuthRequest, { requestId });
  if (!process.env.MCP_KEY || r?.status !== "pending" || !r.redirectUri) return null;
  const to = new URL(r.redirectUri);
  return { name: r.clientName ?? "An agent", to: to.host || to.protocol };
}

const tidied = (code: string) => code.toUpperCase().replace(/[^A-Z2-7]/g, "");
/** A one-time code, for someone who can't copy the key: 100 random bits, in letters easy to type on a phone. */
export const code = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> => {
    const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", made = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => letters[b & 31]).join("");
    await ctx.db.insert("codes", { hash: await sha256(made), until: Date.now() + 15 * 60_000 });
    return made.match(/.{5}/g)!.join("-");
  },
});
/** Whether it was good. It is not any more. */
export const spend = internalMutation({
  args: { hash: v.string() },
  handler: async (ctx, { hash }) => {
    const c = (await ctx.db.query("codes").collect()).find((x) => x.hash === hash);
    if (c) await ctx.db.delete("codes", c._id);
    return !!c && c.until > Date.now();
  },
});

/** Whether this is a one-time code. It is spent by asking. */
export const codeIsGood = async (ctx: ActionCtx, typed: string): Promise<boolean> => ctx.runMutation(internal.apply.signin.spend, { hash: await sha256(tidied(typed)) });

/** The owner's answer, with MCP_KEY, or `true` if they have shown in another way that the copy is theirs (connect.ts). Returns where to send their browser: back to the agent. "wrong key" changes nothing, so they can try again. */
export async function answer(ctx: ActionCtx, requestId: string, yes: boolean, key: string | true): Promise<{ go: string } | "wrong key" | "expired"> {
  const userId = await holder();
  if (!userId) return "expired";
  if (yes && key !== true && `key_${await sha256(key.trim())}` !== userId) return "wrong key";
  const code = randomToken();
  const r = await ctx.runMutation(components.mcp.oauth.decideAuthRequest, { requestId, userId, approved: yes, codeTtlMs: 60_000, ...(yes ? { codeHash: await sha256(code) } : {}) });
  if (r?.kind !== "redirect") return "expired";
  const go = new URL(r.redirectUri);
  for (const [k, value] of Object.entries({ ...(yes ? { code } : { error: "access_denied" }), state: r.state, iss: signIn.issuer })) if (value !== undefined) go.searchParams.set(k, value);
  return { go: go.toString() };
}
