// What a new copy still needs from its owner, while they are giving it. The owner does their whole part on one page, the one that also lets their
// agent in (apply/connect.ts), so nothing goes through a chat or needs a terminal. `npm run setup` (src/setup.ts), on the machine that sets the copy up,
// opens it and does the rest: it moves each key into this deployment's settings and deletes it here.
// Whoever has the link, or has given a one-time code (apply/signin.ts), can put things in and let an agent in. No key is ever shown again.
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./functions";
import { randomToken, sha256 } from "./lib";

const HOUR = 3_600_000;
export const WANTS = ["GITHUB", "MODAL", "E2B_API_KEY", "CHATGPT", "INFERENCE_API_KEY"]; // in the order the page asks for them

const row = async (ctx: QueryCtx) => { const r = await ctx.db.query("setup").first(); return r && r.until > Date.now() ? r : null; };
/** Whose turn it is: the holder of a link's token, or someone GitHub sent back with what it was given to return. */
const whoArgs = { t: v.optional(v.string()), state: v.optional(v.string()) };
async function theirs(ctx: QueryCtx, { t, state }: { t?: string; state?: string }) {
  const r = await row(ctx);
  return r && (t ? r.links.includes(await sha256(t)) : !!state && r.state === state) ? r : null;
}
const later = () => ({ until: Date.now() + HOUR }); // an hour from the last thing done

/** A new link, which ends any before it. */
export const open = internalMutation({
  args: { wants: v.array(v.string()) },
  handler: async (ctx, { wants }): Promise<string> => {
    if (!wants.length || wants.some((w) => !WANTS.includes(w))) throw new Error(`Ask for any of ${WANTS.join(", ")}`);
    const old = await ctx.db.query("setup").first(), t = randomToken();
    if (old) await ctx.db.delete("setup", old._id);
    await ctx.db.insert("setup", { links: [await sha256(t)], ...later(), wants: WANTS.filter((w) => wants.includes(w)), done: [], got: {}, notes: {}, state: randomToken() });
    return `${process.env.CONVEX_SITE_URL}/connect?t=${t}`;
  },
});

// ---- For src/setup.ts ----

export const entered = internalQuery({ args: {}, handler: async (ctx) => { const r = await row(ctx); return r && { wants: r.wants, got: r.got }; } });
/** Something for the page to say about one of them, such as ChatGPT's code. */
export const say = internalMutation({
  args: { what: v.string(), note: v.optional(v.string()), again: v.optional(v.boolean()) }, // again: they have to do it once more
  handler: async (ctx, { what, note, again }) => {
    const r = await row(ctx);
    if (!r) return;
    const { [what]: _, ...notes } = r.notes, { [what]: given, ...got } = r.got;
    await ctx.db.patch("setup", r._id, { ...later(), notes: note === undefined ? notes : { ...notes, [what]: note }, got: again || given === undefined ? got : r.got });
  },
});
/** It is where it belongs: forget it. */
export const moved = internalMutation({
  args: { what: v.string() },
  handler: async (ctx, { what }) => {
    const r = await row(ctx);
    if (!r) return;
    const { [what]: _, ...got } = r.got, { [what]: __, ...notes } = r.notes;
    await ctx.db.patch("setup", r._id, { ...later(), got, notes, wants: r.wants.filter((w) => w !== what), done: [...r.done, what] });
  },
});
/** An agent waits for a yes: show it on the open page. */
export const waiting = internalMutation({
  args: { request: v.string() },
  handler: async (ctx, { request }) => { const r = await row(ctx); if (r) await ctx.db.patch("setup", r._id, { request, ...later() }); return !!r; },
});

// ---- For the page ----

export type Setup = Pick<Doc<"setup">, "wants" | "done" | "notes" | "state" | "request"> & { has: string[]; app?: string };
export const allowed = internalQuery({
  args: whoArgs,
  handler: async (ctx, who): Promise<Setup | null> => {
    const r = await theirs(ctx, who);
    return r && { wants: r.wants, done: r.done, notes: r.notes, state: r.state, request: r.request, has: Object.keys(r.got), ...(r.got.GITHUB ? { app: JSON.parse(r.got.GITHUB).slug } : {}) };
  },
});
export const enter = internalMutation({
  args: { who: v.object(whoArgs), values: v.record(v.string(), v.string()) },
  handler: async (ctx, { who, values }): Promise<boolean> => {
    const r = await theirs(ctx, who);
    if (r) await ctx.db.patch("setup", r._id, { ...later(), got: { ...r.got, ...Object.fromEntries(Object.entries(values).filter(([k]) => r.wants.includes(k))) } });
    return !!r;
  },
});
/** Someone gave a good code while there are things left to do: a link of their own to the page, or null if there is nothing left. */
export const join = internalMutation({
  args: { request: v.string() },
  handler: async (ctx, { request }): Promise<string | null> => {
    const r = await row(ctx);
    if (!r?.wants.length) return null;
    const t = randomToken();
    await ctx.db.patch("setup", r._id, { ...later(), request, links: [...r.links, await sha256(t)] });
    return t;
  },
});
/** Their agent has its answer. The page is over once nothing is left to do. */
export const answered = internalMutation({
  args: {},
  handler: async (ctx) => {
    const r = await row(ctx);
    if (r?.wants.length) await ctx.db.patch("setup", r._id, { request: undefined });
    else if (r) await ctx.db.delete("setup", r._id);
  },
});

export const tidy = internalMutation({
  args: {},
  handler: async (ctx) => {
    const r = await ctx.db.query("setup").first();
    if (r && r.until < Date.now()) await ctx.db.delete("setup", r._id);
    for (const c of await ctx.db.query("codes").collect()) if (c.until < Date.now()) await ctx.db.delete("codes", c._id);
  },
});
