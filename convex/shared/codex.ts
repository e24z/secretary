// The model by way of the owner's Codex login: one approval (`codex login --device-auth`) covers model calls, whose
// answers also say what is used of their ChatGPT plan (quota.ts). Codex keeps the login on the machine it was made on, and is the only one to renew it. That machine sends the present access
// token here (src/plan.ts, quota.ts), never the one that renews it, so if the machine stops, this copy stops using the plan when the token ends.
//
// The calls go to the service Codex itself uses, as pi's own "openai-codex" provider does. OpenAI documents another way for other
// apps, Sign in with ChatGPT, but its terms want the sign-in kept on the owner's own machine, not in a cloud such as Convex:
// https://openai.com/policies/sign-in-with-chatgpt-terms/
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery, type ActionCtx, type MutationCtx, type QueryCtx } from "./functions";
import { report } from "./lib";

export const CODEX = "https://chatgpt.com/backend-api/codex";
const AGAIN = "On the machine Codex is signed in on, run the command `npm run plan` gave, and see AGENTS.md if it says the login has ended";

const row = (ctx: QueryCtx) => ctx.db.query("codex").first();
export const login = internalQuery({ args: {}, handler: (ctx) => row(ctx) });

/** Use the login this machine is about to send (`npm run plan`). Until then nothing of the kind is kept. */
export const use = internalMutation({ args: {}, handler: async (ctx) => { if (!await row(ctx)) await ctx.db.insert("codex", {}); } });
/** Whether the owner has chosen their ChatGPT plan, even if the login has since ended: Secretary never turns to an API key by itself, which would cost money. */
export const chosen = async (ctx: QueryCtx) => !!await row(ctx);
/** Stop using the plan. Model calls go back to INFERENCE_BASE_URL. */
export const disconnect = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> => {
    const r = await row(ctx);
    if (!r) return "Secretary was not using a Codex login.";
    await ctx.db.delete("codex", r._id);
    return "Secretary no longer uses the Codex login. Codex itself is still signed in on its machine.";
  },
});

export const loginArgs = { access: v.string(), account: v.string(), until: v.number() };
export async function keep(ctx: MutationCtx, sent: { access: string; account: string; until: number }) {
  const r = await row(ctx);
  if (r) await ctx.db.patch("codex", r._id, { ...sent, told: undefined });
}

const over = (r: { until?: number }) => !r.until || r.until < Date.now() + 60_000;
/** Whether the plan is to be used, and the login for it has ended. */
export const lapsed = async (ctx: QueryCtx) => { const r = await row(ctx); return !!r && over(r); };

/** What a call needs, or why there can be none. */
function calling(r: { access?: string; account?: string; until?: number }) {
  if (!r.access || !r.account || !r.until || over(r)) throw new Error(`the Codex login has ${r.until ? "ended" : "not arrived"}. ${AGAIN}`);
  return { base: CODEX, headers: { authorization: `Bearer ${r.access}`, "chatgpt-account-id": r.account, originator: "secretary" }, until: r.until };
}

/** Where the model is, and the headers it asks for. `until`: when they end, which only a ChatGPT plan's do. */
export async function inference(ctx: ActionCtx): Promise<{ base: string; headers: Record<string, string>; until?: number }> {
  const r = await ctx.runQuery(internal.shared.codex.login, {});
  return r ? calling(r) : { base: process.env.INFERENCE_BASE_URL!, headers: { authorization: `Bearer ${process.env.INFERENCE_API_KEY}` } };
}

/** Every minute: say so once when a login that was in use ends. */
export const tidy = internalMutation({
  args: {},
  handler: async (ctx) => {
    const r = await row(ctx);
    if (!r?.until || r.told || !over(r)) return;
    await ctx.db.patch("codex", r._id, { told: true });
    await report(ctx, "core", `Secretary can no longer use the ChatGPT plan: no fresh Codex login has arrived. ${AGAIN}`);
  },
});
