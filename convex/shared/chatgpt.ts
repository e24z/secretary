// Sign in with ChatGPT: the model paid for by the owner's ChatGPT plan, in place of an API key. The owner signs in once (src/signin.ts,
// AGENTS.md); from then on every model call uses their plan, and INFERENCE_BASE_URL and INFERENCE_API_KEY are left alone. The other way to use a plan,
// and the first choice in AGENTS.md, is a Codex login (codex.ts). Whichever was set up last is the one in use.
//
// The whole exchange happens here, so no token is ever outside this deployment: `begin` gives the address the owner opens, and `finish` takes
// the address their browser ends up at, which holds a code that is worth nothing without the secret kept here. An access token lasts an hour.
// Its replacement also replaces the refresh token, so only one renewal may go on at a time (`take`).
// OpenAI's description: https://developers.openai.com/siwc/token-sharing-open-source
import { ConvexError, v } from "convex/values";
import { decodeJwt } from "jose";
import { internal } from "../_generated/api";
import { calling, drop } from "./codex";
import { internalAction, internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./functions";
import { report } from "./lib";

const AUTHORIZE = "https://auth.openai.com/api/accounts/authorize", TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
const DISCOVERY = "https://auth.openai.com/.well-known/openid-configuration";
const API = "https://api.openai.com/v1";
export const REDIRECT = "http://127.0.0.1:1455/auth/callback"; // on the computer the browser is on; nothing need be listening (AGENTS.md)
const PLAN = "chatgpt.tokens.use.direct"; // the permission that lets calls use the plan
const AGAIN = "Sign in with ChatGPT again: npm run signin";

const row = (ctx: QueryCtx) => ctx.db.query("chatgpt").first();
const base64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** Whether the owner has chosen their ChatGPT plan, even if the login has since ended: Secretary never turns to an API key by itself, which would cost money. */
export const signedIn = async (ctx: QueryCtx) => !!(await row(ctx))?.clientId || !!await ctx.db.query("codex").first();

/** Start signing in. The owner opens the address and presses Allow. */
export const begin = internalAction({
  args: {},
  handler: async (ctx): Promise<{ url: string }> => {
    const state = random(), verifier = random(), nonce = random();
    const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const host = await ctx.runMutation(internal.shared.chatgpt.starting, { state, verifier, nonce, host: `urn:uuid:${crypto.randomUUID()}` });
    return { url: `${AUTHORIZE}?${new URLSearchParams({ client_id: "dynamic_agent_client", agent_name_hint: "Secretary", ext_agent_host_id: host,
      response_type: "code", redirect_uri: REDIRECT, resource: API, scope: `openid profile email offline_access resource.invoke ${PLAN}`,
      state, nonce, code_challenge: challenge, code_challenge_method: "S256" })}` };
  },
});

export const starting = internalMutation({
  args: { state: v.string(), verifier: v.string(), nonce: v.string(), host: v.string() },
  handler: async (ctx, { host, ...secrets }) => {
    const r = await row(ctx), pending = { ...secrets, until: Date.now() + 30 * 60_000 };
    if (r) await ctx.db.patch("chatgpt", r._id, { pending }); // the host's name stays the same
    else await ctx.db.insert("chatgpt", { host, pending });
    return r?.host ?? host;
  },
});

export const pending = internalQuery({ args: {}, handler: async (ctx) => (await row(ctx))?.pending ?? null });

/** Finish, with the whole address the browser ended at. `models`: those Secretary uses; any the plan does not list are returned. */
export const finish = internalAction({
  args: { callback: v.string(), models: v.optional(v.array(v.string())) },
  handler: async (ctx, { callback, models = [] }): Promise<{ signedIn: true; notOnThisPlan: string[] }> => {
    const p = await ctx.runQuery(internal.shared.chatgpt.pending, {});
    if (!p || p.until < Date.now()) throw new ConvexError("No sign-in is under way, or it took over half an hour. Start again: npm run signin");
    if (!callback.trim().startsWith(`${REDIRECT}?`)) throw new ConvexError(`Give the whole address the browser ended at. It starts with ${REDIRECT}`);
    const q = new URL(callback.trim()).searchParams;
    if (q.get("state") !== p.state) throw new ConvexError("That address is from another sign-in. Use the newest link");
    if (q.get("error")) throw new ConvexError(`ChatGPT did not allow it: ${q.get("error")}`);
    const code = q.get("code"), clientId = q.get("client_id");
    if (!code || !clientId) throw new ConvexError("That address has no sign-in code in it. Start again: npm run signin");
    const t = await token({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: p.verifier, redirect_uri: REDIRECT });
    // It came straight from OpenAI over TLS, so its signature adds nothing; these say it answers this sign-in.
    const id = decodeJwt(t.id_token ?? "");
    if (id.nonce !== p.nonce || ![id.aud].flat().includes(clientId)) throw new ConvexError("OpenAI answered another sign-in. Start again: npm run signin");
    if (!String(t.scope).split(" ").includes(PLAN)) throw new ConvexError("The sign-in did not include use of the ChatGPT plan, which needs Plus or Pro");
    await ctx.runMutation(internal.shared.chatgpt.save, { clientId, ...kept(t) });
    const res = models.length ? await fetch(`${API}/models`, { headers: { authorization: `Bearer ${t.access_token}` } }).catch(() => null) : null;
    const listed: any = res?.ok ? await res.json() : null;
    const names = (listed?.models ?? listed?.data)?.map((m: any) => m.slug ?? m.id) as string[] | undefined;
    return { signedIn: true, notOnThisPlan: names ? models.filter((m) => !names.includes(m)) : [] };
  },
});

interface Tokens { access_token: string; refresh_token: string; id_token?: string; scope?: string; expires_in: number }
const kept = (t: Tokens) => ({ access: t.access_token, refresh: t.refresh_token, until: Date.now() + t.expires_in * 1000 });

class Refused extends Error {}
async function token(params: Record<string, string>): Promise<Tokens> {
  const r = await fetch(TOKEN, { method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams({ ...params, resource: API }) });
  const body: any = await r.json().catch(() => ({}));
  if (r.ok && body.access_token && body.refresh_token && body.expires_in > 0) return body;
  const code = String(body.error?.code ?? body.error ?? r.status); // never the body: it could hold a token
  throw new (/^(invalid_grant|invalid_client|invalid_refresh_token|token_expired|refresh_token_\w+)$/.test(code) ? Refused : Error)(`OpenAI refused the sign-in: ${code}`);
}

/** New tokens. */
export const save = internalMutation({
  args: { clientId: v.optional(v.string()), access: v.string(), refresh: v.string(), until: v.number() },
  handler: async (ctx, { clientId, ...tokens }) => {
    const r = (await row(ctx))!;
    await ctx.db.patch("chatgpt", r._id, { ...tokens, ...(clientId ? { clientId, pending: undefined } : {}), renewing: undefined, ended: undefined });
    if (clientId) await drop(ctx);
  },
});

/** The present token if it lasts `margin` longer; else the right to renew it, which one caller has at a time. */
export const take = internalMutation({
  args: { margin: v.number() },
  handler: async (ctx, { margin }) => {
    const r = await row(ctx), now = Date.now();
    if (!r?.clientId) return null;
    if (r.ended || !r.access || !r.refresh || !r.until) return { ended: r.ended ?? "it is not complete" };
    const access = r.until > now + 60_000 ? r.access : undefined;
    if (access && r.until > now + margin) return { access };
    if ((r.renewing ?? 0) > now) return access ? { access } : { wait: true };
    await ctx.db.patch("chatgpt", r._id, { renewing: now + 60_000 });
    return { access, renew: { client_id: r.clientId, refresh_token: r.refresh } };
  },
});

export const notRenewed = internalMutation({
  args: { ended: v.optional(v.string()) },
  handler: async (ctx, { ended }) => {
    const r = (await row(ctx))!;
    await ctx.db.patch("chatgpt", r._id, { renewing: undefined, ended });
    if (ended) await report(ctx, "core", `Secretary can no longer use the ChatGPT plan (${ended}). ${AGAIN}`);
  },
});

/** An access token that lasts at least `margin`, if one can be had, or null if the owner has not signed in with ChatGPT. */
export async function fresh(ctx: ActionCtx, margin = 10 * 60_000): Promise<string | null> {
  for (let i = 0; i < 20; i++) {
    const t = await ctx.runMutation(internal.shared.chatgpt.take, { margin });
    if (!t) return null;
    if (t.ended) throw new Error(`the ChatGPT sign-in has ended: ${t.ended}. ${AGAIN}`);
    if (t.renew) {
      try {
        const got = kept(await token({ grant_type: "refresh_token", ...t.renew }));
        await ctx.runMutation(internal.shared.chatgpt.save, got);
        return got.access;
      } catch (e) {
        await ctx.runMutation(internal.shared.chatgpt.notRenewed, e instanceof Refused ? { ended: e.message } : {});
        if (t.access && !(e instanceof Refused)) return t.access; // OpenAI could not be reached; this one still works
        throw e;
      }
    }
    if (t.access) return t.access;
    await new Promise((ok) => setTimeout(ok, 1000)); // another is renewing it
  }
  throw new Error("the ChatGPT sign-in could not be renewed in time");
}

/** Where the model is, and the headers it asks for. `until`: when they end, which only a ChatGPT plan's do. */
export async function inference(ctx: ActionCtx): Promise<{ base: string; headers: Record<string, string>; until?: number }> {
  const codex = await ctx.runQuery(internal.shared.codex.login, {});
  if (codex) return calling(codex);
  const access = await fresh(ctx);
  if (!access) return { base: process.env.INFERENCE_BASE_URL!, headers: { authorization: `Bearer ${process.env.INFERENCE_API_KEY}` } };
  return { base: API, headers: { authorization: `Bearer ${access}` }, until: (await ctx.runQuery(internal.shared.chatgpt.until, {}))! };
}
export const until = internalQuery({ args: {}, handler: async (ctx) => (await row(ctx))?.until ?? null });

/** Every minute: renew well before the end, so that nothing has to wait for it. */
export const tidy = internalMutation({
  args: {},
  handler: async (ctx: MutationCtx) => {
    const r = await row(ctx);
    if (r?.until && !r.ended && r.until < Date.now() + 20 * 60_000) await ctx.scheduler.runAfter(0, internal.shared.chatgpt.renew, {});
  },
});
export const renew = internalAction({ args: {}, handler: async (ctx) => { await fresh(ctx, 20 * 60_000); } });

/** Stop using the plan, and tell OpenAI. Model calls go back to INFERENCE_BASE_URL. */
export const disconnect = internalAction({
  args: {},
  handler: async (ctx): Promise<string> => {
    const { had, codex } = await ctx.runMutation(internal.shared.chatgpt.forget, {});
    if (!had) return codex ? "Secretary no longer uses the Codex login. Codex itself is still signed in on its machine." : "There was no ChatGPT sign-in.";
    try {
      const { revocation_endpoint } = await (await fetch(DISCOVERY)).json();
      const r = await fetch(revocation_endpoint, { method: "POST", body: new URLSearchParams({ ...had, token_type_hint: "refresh_token" }) });
      if (r.ok) return "Signed out of ChatGPT.";
    } catch { /* said below */ }
    return "Signed out here, but OpenAI did not confirm it. Disconnect Secretary in ChatGPT too: Settings, Security and login.";
  },
});
export const forget = internalMutation({
  args: {},
  handler: async (ctx) => {
    const r = await row(ctx), codex = await drop(ctx);
    if (!r?.clientId) return { had: null, codex };
    await ctx.db.replace("chatgpt", r._id, { host: r.host });
    return { had: r.refresh ? { token: r.refresh, client_id: r.clientId } : null, codex };
  },
});
