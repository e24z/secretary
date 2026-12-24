// How the owner's agent gets in. It is given /mcp and nothing secret; Convex's MCP component runs the sign-in (OAuth 2.1)
// that ChatGPT, Claude and Codex know how to do, and keeps only hashes of what it hands out. The one step that is ours is
// saying yes: a page (/connect, in http.ts) where the owner proves the copy is theirs with MCP_KEY.
// A program that can send a header may instead use MCP_KEY itself as its bearer token.
// The component's own tool server is not used: it has no events (events.ts). `serve` in mcp.ts answers instead.
import { McpServer } from "@convex-dev/mcp";
import { components } from "../_generated/api";
import type { ActionCtx } from "../shared/functions";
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

/** The owner's answer. Returns where to send their browser: back to the agent. "wrong key" changes nothing, so they can try again. */
export async function answer(ctx: ActionCtx, requestId: string, yes: boolean, key: string): Promise<{ go: string } | "wrong key" | "expired"> {
  const userId = await holder();
  if (!userId) return "expired";
  if (yes && `key_${await sha256(key.trim())}` !== userId) return "wrong key";
  const code = randomToken();
  const r = await ctx.runMutation(components.mcp.oauth.decideAuthRequest, { requestId, userId, approved: yes, codeTtlMs: 60_000, ...(yes ? { codeHash: await sha256(code) } : {}) });
  if (r?.kind !== "redirect") return "expired";
  const go = new URL(r.redirectUri);
  for (const [k, value] of Object.entries({ ...(yes ? { code } : { error: "access_denied" }), state: r.state, iss: signIn.issuer })) if (value !== undefined) go.searchParams.set(k, value);
  return { go: go.toString() };
}
