// How much Secretary does, by how the model is paid for.
//
//   An API key       as many research sessions as the applicant allows; dollars are the limit (costs.ts).
//   A ChatGPT plan   what the applicant asks for may use all of it. Fixing itself stops once any window of the plan is down to its last 20%, whoever used
//                    the rest, until that window starts again; they can change the 20 (`save_settings`, keep). The plan gives one total, so a share of
//                    it can't be set aside for Secretary. The model's own answers say what is used (limit.ts), so Secretary asks before it starts
//                    anything, and every 10 minutes while it works (`lookFirst`). Without a recent reading, one session at a time.
//
// Either way, once the model's account says it is at a limit, research pauses until the limit should be over. What the applicant asked for
// still starts, as many forms need no model; if one turns out to, it waits too (runs.ts), and goes on first.
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { chosen, inference, keep, lapsed, loginArgs } from "./codex";
import { httpAction, internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./functions";
import { limitArg, limitWords, probe, type Limit, type Window } from "./limit";
import { currentVersion, launchSoon, post, report } from "./lib";
import { publish } from "../apply/events";
import { researchConfig } from "./repo";

/** Whether model calls use a ChatGPT plan: by a Codex login, or INFERENCE_BASE_URL is an endpoint in front of one (INFERENCE_PLAN=chatgpt). */
export const onPlan = async (ctx: QueryCtx) => process.env.INFERENCE_PLAN === "chatgpt" || await chosen(ctx);

// ---- What is used ----

const LOOK_MS = 10 * 60_000, FRESH_MS = 25 * 60_000; // one comes every 10 minutes while it matters, so this allows for one to be missed
const SILENT_MS = 4 * 3_600_000; // to ask again where the answers don't say
export const KEEP = 20; // the percent of each window left to the applicant, unless they say otherwise

/** The windows with no more than `keep` percent left. One whose time is over has started again. */
export const low = (windows: Window[], keep: number, now: number) => windows.filter((w) => now < w.resetsAt && w.used >= 100 - keep);
const nameOf = (w: Window) => w.minutes === 7 * 24 * 60 ? "week" : `${Math.round(w.minutes / 60)}-hour window`;

/** Whether fixing has to stop for the applicant's part of the plan: until when, or null. */
export async function keptForThem(ctx: QueryCtx) {
  const r = await onPlan(ctx) ? await latest(ctx) : null, at = low(r?.windows ?? [], await kept(ctx), Date.now());
  return at.length ? { why: `the ChatGPT plan is down to the last ${await kept(ctx)}% of its ${at.map(nameOf).join(" and its ")}, which is left to the applicant`, until: Math.max(...at.map((w) => w.resetsAt)) } : null;
}

/** Why Secretary may be slow to fix itself, for the applicant, in words that need no other. */
export const slow = async (ctx: QueryCtx, usd: number) => await onPlan(ctx)
  ? "Fixing forms Secretary can't handle yet can be slow. Secretary shares your ChatGPT plan with you, so it stops fixing itself when the plan is nearly used up, and goes on when it resets. Your applications always go first. Want it faster? Just say so."
  : `Fixing forms Secretary can't handle yet can be slow. Secretary spends at most $${usd} a day on fixing itself, and waits when that is used up. Your applications don't wait for this. Want it faster? The limit can be raised.`;

const kept = async (ctx: QueryCtx) => (await ctx.db.query("applicant").unique())?.settings?.keep ?? KEEP;
const latest = (ctx: QueryCtx) => ctx.db.query("quota").first();

/** What src/plan.ts posts with PLAN_KEY, which opens nothing else: the Codex login (codex.ts). */
export const receive = httpAction(async (ctx, req) => {
  if (!process.env.PLAN_KEY || req.headers.get("authorization") !== `Bearer ${process.env.PLAN_KEY}`) return new Response("wrong key\n", { status: 401 });
  const login = (await req.json().catch(() => null))?.login;
  if (!(typeof login?.access === "string" && typeof login.account === "string" && Number.isFinite(login.until))) return new Response("not a login\n", { status: 400 });
  await ctx.runMutation(internal.shared.quota.saveLogin, { access: login.access, account: login.account, until: login.until });
  return new Response("saved\n");
});

export const saveLogin = internalMutation({ args: loginArgs, handler: keep });

export const save = internalMutation({
  args: { at: v.number(), windows: v.array(v.object({ used: v.number(), minutes: v.number(), resetsAt: v.number() })) },
  handler: async (ctx, reading) => {
    const before = await latest(ctx);
    if (!before) await ctx.db.insert("quota", reading);
    else if (reading.at >= before.at) await ctx.db.patch("quota", before._id, reading);
  },
});

/** On a plan, ask what is used now, if that was last heard a while ago. True if it was only asked just now: whoever wants to start something on
 * the plan waits for the next minute. Called only when there is such a thing, as asking uses a little, and can begin a window. */
export async function lookFirst(ctx: MutationCtx) {
  if (!await onPlan(ctx) || await paused(ctx) || await lapsed(ctx)) return false;
  const r = await latest(ctx), now = Date.now();
  if (r && (r.at > now - LOOK_MS || (r.looked ?? 0) > now - (r.windows.length ? LOOK_MS : SILENT_MS))) return false;
  if (r) await ctx.db.patch("quota", r._id, { looked: now });
  else await ctx.db.insert("quota", { at: 0, windows: [], looked: now });
  await ctx.scheduler.runAfter(0, internal.shared.quota.look, { version: await currentVersion(ctx) });
  return true;
}
export const look = internalAction({
  args: { version: v.string() },
  handler: async (ctx, { version }): Promise<void> => {
    const { base, headers } = await inference(ctx);
    let windows: Window[] | undefined;
    const limit = await probe(base, (await researchConfig(version)).model, headers, (w) => { windows = w; });
    if (windows) await ctx.runMutation(internal.shared.quota.save, { at: Date.now(), windows });
    await ctx.runMutation(internal.shared.quota.looked, limit ? { limit } : {});
  },
});
export const looked = internalMutation({
  args: { limit: v.optional(limitArg) },
  handler: async (ctx, { limit }) => { if (limit) await pause(ctx, limit); else if ((await paused(ctx))?.over) await goOn(ctx); },
});

/** Where src/plan.ts sends them. */
export const address = internalQuery({ args: {}, handler: async () => `${process.env.CONVEX_SITE_URL}/plan` });

// ---- The limit itself ----

const FIRST_MS = 15 * 60_000, MOST_MS = 4 * 3_600_000;

/** The account said it is at a limit. Look again when it should be over, or at growing intervals: a look is one refused request. */
export async function pause(ctx: MutationCtx, limit: Limit) {
  const now = Date.now(), before = await ctx.db.query("pause").first(), tries = (before?.tries ?? 0) + 1;
  if (before && before.until > now) return; // another box saw the same limit
  const wait = limit.resetsAt && limit.resetsAt > now ? limit.resetsAt + 60_000 - now : FIRST_MS * 2 ** Math.min(tries - 1, 10);
  const next = { why: limitWords(limit), until: now + Math.min(MOST_MS, wait), tries };
  if (before) await ctx.db.patch("pause", before._id, next);
  else {
    await ctx.db.insert("pause", next);
    if (limit.kind === "money") await report(ctx, "core", `Research is paused, and forms that need the model wait: ${next.why}. Both go on by themselves once the account can pay.`);
    else await post(ctx, "core", `Research is paused, and forms that need the model wait: ${next.why}.`);
  }
  const version = await currentVersion(ctx).catch(() => null);
  if (version) await ctx.scheduler.runAt(next.until, internal.shared.quota.look, { version });
}

/** The pause, if there is one. `over`: it is time to look whether the limit is. */
export async function paused(ctx: QueryCtx) {
  const p = await ctx.db.query("pause").first();
  return p && { why: p.why, until: p.until, over: p.until <= Date.now() };
}

/** Why nothing can use the model now, or null. */
export async function held(ctx: QueryCtx) {
  const p = await paused(ctx);
  return await lapsed(ctx) ? "the login for the ChatGPT plan has ended, and the machine it is on has to send a new one (AGENTS.md, \"Using a ChatGPT plan\")"
    : p && !p.over ? `${p.why}. Secretary looks again by itself at ${new Date(p.until).toISOString()}` : null;
}

/** The model answered. */
export const works = internalMutation({ args: {}, handler: (ctx) => goOn(ctx) });

/** The limit is over: what waited goes on, and whoever's fill it ended is told, as a fill is for when they are there to review it. */
async function goOn(ctx: MutationCtx) {
  const p = await ctx.db.query("pause").first();
  if (!p) return;
  await ctx.db.delete("pause", p._id);
  await post(ctx, "core", "Research goes on: the model answers again.");
  await launchSoon(ctx);
  for (const app of await ctx.db.query("applications").withIndex("by_state_until", (q) => q.eq("state.kind", "ready")).collect())
    if (app.runId && (await ctx.db.get(app.runId))?.waits) await publish(ctx, "goesOn", app._id);
}

// ---- What follows ----

/** How many research sessions may run now, of the `max` the applicant allows. */
export async function sessionsNow(ctx: QueryCtx, max: number) {
  const p = await paused(ctx);
  if (await lapsed(ctx)) return 0;
  if (p) return p.over ? Math.min(1, max) : 0; // one goes first, to look
  if (!await onPlan(ctx)) return max;
  return await keptForThem(ctx) ? 0 : await heard(ctx) ? max : Math.min(1, max);
}
/** Whether what is used was heard lately. */
const heard = async (ctx: QueryCtx) => { const r = await latest(ctx); return !!r?.windows.length && Date.now() - r.at < FRESH_MS; };

/** Which of Secretary's own runs may start: a researcher's trials and the test of its fix finish what its session began, but new test fills stop where fixing does. */
export async function testsNow(ctx: QueryCtx): Promise<"all" | "begun" | "none"> {
  const p = await paused(ctx);
  if ((p && !p.over) || await lapsed(ctx)) return "none";
  return await keptForThem(ctx) ? "begun" : "all";
}

/** For the owner's agent (costs.ts): the plan's quota as last heard, and any pause. */
export async function quotaView(ctx: QueryCtx, max: number) {
  const r = await latest(ctx), p = await paused(ctx), keep = await kept(ctx), stop = await keptForThem(ctx), iso = (at: number) => new Date(at).toISOString();
  return { ...(p ? { paused: { because: p.why, looksAgainAt: iso(p.until) } } : {}),
    ...(await lapsed(ctx) ? { codexLogin: "ended, or not sent yet: nothing can use the model until the machine it is on sends a new one" } : {}),
    ...(await onPlan(ctx) ? { chatgptPlan: r?.windows.length ? { readAt: iso(r.at), recent: await heard(ctx),
      windows: r.windows.map((w) => ({ hours: Math.round(w.minutes / 60), usedPercent: Math.round(w.used), resetsAt: iso(w.resetsAt) })) }
      : "no reading yet of what is used",
      fixing: { stopsAtPercentLeft: keep, now: stop ? `stopped until ${iso(stop.until)}: ${stop.why}` : await heard(ctx) ? `up to ${max} at once` : "one at a time, as nothing recent says how much of the plan is used",
        toChange: "save_settings, keep: a larger number leaves the applicant more, a smaller one lets fixing go on for longer" } } : {}) };
}
