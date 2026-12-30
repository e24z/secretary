// How much Secretary does, by how the model is paid for.
//
//   An API key       as many research sessions as the applicant allows; dollars are the limit (costs.ts).
//   A ChatGPT plan   one rule, on every window the plan has: what the applicant asks for goes first, and may use all of it. What Secretary does
//                    for itself gets only the spare: what is in reserve (the share of the window that has passed, less the share used)
//                    beyond the part kept for the applicant: 20% in a window of hours, unless they say otherwise (`save_settings`, keep), and
//                    in the week none (keepWeek), so research may take it to an even pace and not into deficit. `room` turns that into a number of
//                    sessions, by what earlier ones took (`measure`), and `explain` puts it in words. The model's own answers say what is used
//                    (limit.ts), so Secretary asks before it starts anything (`lookFirst`). Without a recent reading, one session at a time.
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
import type { Doc, Id } from "../_generated/dataModel";
import { researchConfig } from "./repo";

/** Whether model calls use a ChatGPT plan: by a Codex login, or INFERENCE_BASE_URL is an endpoint in front of one (INFERENCE_PLAN=chatgpt). */
export const onPlan = async (ctx: QueryCtx) => process.env.INFERENCE_PLAN === "chatgpt" || await chosen(ctx);

// ---- What is used ----

export interface Reading { at: number; windows: Window[] }

const LOOK_MS = 10 * 60_000, FRESH_MS = 25 * 60_000; // one comes every 10 minutes while it matters, so this allows for one to be missed
const SILENT_MS = 4 * 3_600_000; // to ask again where the answers don't say
const DAY = 24 * 60;
export const KEEP = 20, WEEK_KEEP = 0; // points of reserve kept for the applicant, in a window of hours and in a week, unless they say otherwise
const GUESS = 10, LONG_GUESS = 2; // points a session takes, of a window of hours and of a week, until enough have been measured
const MEASURED = 3, LATELY = 10; // sessions it takes to go by them, and how many of the last ones count
const long = (w: Pick<Window, "minutes">) => w.minutes >= DAY;

// Pace as CodexBar works it out, whose words "in reserve" and "in deficit" are (MIT, https://github.com/steipete/CodexBar, UsagePace.swift): an even
// use of the window, against what is used. It too says nothing of a window's first 3%, when one call can look like a deficit, and calls 2 points either way on pace.
const EARLY = 3, ON_PACE = 2;

/** The share of the window that has passed, in points. */
const passed = (w: Window, now: number) => Math.min(100, Math.max(0, 100 * (1 - (w.resetsAt - now) / (w.minutes * 60_000))));
/** Points of quota in reserve: negative when more is used than an even use of the window would have. */
export const reserve = (w: Window, now: number) => now >= w.resetsAt ? 0 : passed(w, now) - w.used; // it has started again since
export const inDeficit = (w: Window, now: number, allowed = 0) => now < w.resetsAt && passed(w, now) >= EARLY && reserve(w, now) < -allowed - ON_PACE;

/** `keep`, `keepWeek`: the points kept for the applicant, in a window of hours and in a week. Below 0, research may run that far ahead of the week's pace. `took`: what a session took of a window so long, if that is known. */
export interface Rule { keep: number; keepWeek: number; took: (minutes: number) => number | undefined }
/** 20 points of a week would stop research for its first day and a half or more. With none, what a session takes must still be in reserve first (`room`):
 * if it were enough not to be in deficit, three at once would use up the week some hours before its end. */
const kept = (w: Window, { keep, keepWeek }: Rule) => long(w) ? keepWeek : keep;
/** Points in reserve beyond those kept. */
export const spare = (w: Window, now: number, rule: Rule) => reserve(w, now) - kept(w, rule);
const takes = (w: Window, rule: Rule) => rule.took(w.minutes) ?? (long(w) ? LONG_GUESS : GUESS);

/** How many sessions a plan has room for, up to `max`: as many as the spare of every window covers. */
export function room(reading: Reading | null, now: number, max: number, rule: Rule): number {
  const one = Math.min(1, max);
  if (!reading?.windows.length) return one;
  // An old reading of the week still counts, as it was, until that week is over.
  if (now - reading.at >= FRESH_MS) return reading.windows.some((w) => long(w) && now < w.resetsAt && inDeficit(w, reading.at, Math.max(0, -rule.keepWeek))) ? 0 : one;
  return Math.max(0, Math.min(max, ...reading.windows.map((w) => Math.floor(spare(w, now, rule) / takes(w, rule) + 1e-9))));
}

const pts = (n: number) => `${Math.round(n)}%`;
const agents = (n: number) => n === 0 ? "no research agent" : n === 1 ? "1 research agent" : `${n} research agents`;
/** The rule at work, for the applicant: the pace of each window, and what follows. */
export function explain(reading: Reading | null, now: number, max: number, rule: Rule): string {
  const n = room(reading, now, max, rule);
  if (!reading?.windows.length) return `Nothing says how much of the plan is used, so ${agents(n)} may work at a time.`;
  if (now - reading.at >= FRESH_MS) return `What is used was last heard at ${new Date(reading.at).toISOString()}; until it is heard again, ${agents(n)} may work at a time.`;
  const each = reading.windows.map((w) => {
    const r = reserve(w, now), left = spare(w, now, rule);
    const pace = r > ON_PACE ? `${pts(r)} in reserve` : r < -ON_PACE ? `${pts(-r)} in deficit` : "on pace";
    const which = w.minutes === 7 * DAY ? "week" : long(w) ? `${Math.round(w.minutes / DAY)}-day window` : `${Math.round(w.minutes / 60)}-hour window`;
    const k = kept(w, rule), leaves = k > 0 ? `Research leaves the applicant ${pts(k)} in reserve` : k < 0 ? `Research may put it up to ${pts(-k)} in deficit, as the applicant chose, so it may run out before it resets` : "Research doesn't put it in deficit";
    return `The ${which} is ${pts(passed(w, now))} through and ${pts(w.used)} used, so ${pace}. ${leaves}. ${left > 0 ? `${pts(left)} is spare` : "Nothing is spare"}. `
      + `An agent takes about ${pts(takes(w, rule))}${rule.took(w.minutes) === undefined ? ", a guess until a few have been measured" : ", going by the last ones"}.`;
  });
  return `${each.join(" ")} So ${agents(n)} may work now${n === max ? ", the most the applicant allows" : ""}. What the applicant asks for is never held back for this.`;
}

/** Why Secretary may be slow to fix itself, for the applicant, in words that need no other. */
export const slow = async (ctx: QueryCtx, usd: number) => await onPlan(ctx)
  ? "Fixing forms Secretary can't handle yet can be slow. Secretary shares your ChatGPT plan with you, so for fixing itself it only uses what you're not using. If you've used ChatGPT a lot this week, it slows down or waits. Your applications always go first. Want it faster? Just say so."
  : `Fixing forms Secretary can't handle yet can be slow. Secretary spends at most $${usd} a day on fixing itself, and waits when that is used up. Your applications don't wait for this. Want it faster? The limit can be raised.`;

/** What the applicant keeps, and what the last sessions took. */
async function rule(ctx: QueryCtx): Promise<Rule> {
  const lately = await ctx.db.query("research").order("desc").take(50);
  const took = (minutes: number) => {
    const all = lately.flatMap((s) => s.quota?.took?.find((t) => t.minutes === minutes)?.points ?? []).slice(0, LATELY).sort((a, b) => a - b);
    return all.length < MEASURED ? undefined : Math.max(1, all[Math.floor(all.length / 2)]); // the answers are in whole points
  };
  const set = (await ctx.db.query("applicant").unique())?.settings;
  return { keep: set?.keep ?? KEEP, keepWeek: set?.keepWeek ?? WEEK_KEEP, took };
}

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
  args: { at: v.number(), windows: v.array(v.object({ used: v.number(), minutes: v.number(), resetsAt: v.number() })), session: v.optional(v.id("research")) },
  handler: async (ctx, { session, ...heard }) => {
    const before = await latest(ctx);
    // A window may not start until something is used of it, and say each time that all of it is still to come. It has passed all the same.
    const idle = (w: Window) => before?.windows.find((b) => b.minutes === w.minutes && b.used === 0 && w.used === 0 && b.resetsAt > heard.at && b.resetsAt < w.resetsAt);
    const reading = { at: heard.at, windows: heard.windows.map((w) => idle(w) ?? w) };
    if (session) await measure(ctx, session, reading);
    if (!before) await ctx.db.insert("quota", reading);
    else if (reading.at >= before.at) await ctx.db.patch("quota", before._id, reading);
  },
});

const SHORT_MS = 3 * 60_000; // one that ended sooner says nothing of what one takes
/** What a session took of each window: used at its end less at its start, shared with those that ran beside it. What else used the plan
 * meanwhile counts as well, so `rule` goes by the middle one of several. */
async function measure(ctx: MutationCtx, id: Id<"research">, { windows }: Reading) {
  const s = await ctx.db.get(id);
  if (!s) return;
  if (s.status === "running") return void await ctx.db.patch("research", id, { quota: { from: windows } });
  const from = s._creationTime, to = s.endedAt!;
  if (!s.quota || s.quota.took || to - from < SHORT_MS) return;
  const beside = (o: Doc<"research">) => Math.max(0, Math.min(to, o.endedAt ?? to) - Math.max(from, o._creationTime)) / (to - from);
  const share = (await ctx.db.query("research").order("desc").take(50)).reduce((n, o) => n + beside(o), 0); // itself is 1 of it
  const took = windows.flatMap((w) => {
    const f = s.quota!.from.find((b) => b.minutes === w.minutes);
    const same = f && (Math.abs(f.resetsAt - w.resetsAt) < 5 * 60_000 || (f.used === 0 && f.resetsAt > to)); // it had not started
    return same && w.used >= f.used ? [{ minutes: w.minutes, points: Math.round(10 * (w.used - f.used) / Math.max(1, share)) / 10 }] : [];
  });
  await ctx.db.patch("research", id, { quota: { ...s.quota, took } });
}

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
/** `session`: the one that has just ended, to see what it took. */
export const look = internalAction({
  args: { version: v.string(), session: v.optional(v.id("research")) },
  handler: async (ctx, { version, session }): Promise<void> => {
    const { base, headers } = await inference(ctx);
    let windows: Window[] | undefined;
    const limit = await probe(base, (await researchConfig(version)).model, headers, (w) => { windows = w; });
    if (windows) await ctx.runMutation(internal.shared.quota.save, { at: Date.now(), windows, session });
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
  return await onPlan(ctx) ? room(await latest(ctx), Date.now(), max, await rule(ctx)) : max;
}

/** Which of Secretary's own runs may start: a researcher's trials and the test of its fix finish what its session began, but new test fills wait until the plan has something to spare. */
export async function testsNow(ctx: QueryCtx): Promise<"all" | "begun" | "none"> {
  const p = await paused(ctx), now = Date.now();
  if ((p && !p.over) || await lapsed(ctx)) return "none";
  const r = await onPlan(ctx) ? await latest(ctx) : null;
  if (!r || now - r.at >= FRESH_MS) return "all";
  const by = await rule(ctx);
  return r.windows.every((w) => spare(w, now, by) > 0) ? "all" : "begun";
}

/** For the owner's agent (costs.ts): the plan's quota as last heard, and any pause. */
export async function quotaView(ctx: QueryCtx, max: number) {
  const r = await latest(ctx), p = await paused(ctx), now = Date.now(), by = await rule(ctx), iso = (at: number) => new Date(at).toISOString();
  return { ...(p ? { paused: { because: p.why, looksAgainAt: iso(p.until) } } : {}),
    ...(await lapsed(ctx) ? { codexLogin: "ended, or not sent yet: nothing can use the model until the machine it is on sends a new one" } : {}),
    ...(await onPlan(ctx) ? { chatgptPlan: r?.windows.length ? { readAt: iso(r.at), recent: now - r.at < FRESH_MS,
      windows: r.windows.map((w) => ({ hours: Math.round(w.minutes / 60), usedPercent: Math.round(w.used), inReservePercent: Math.round(reserve(w, now)), sparePercent: Math.max(0, Math.round(spare(w, now, by))), resetsAt: iso(w.resetsAt) })) }
      : "no reading yet of what is used",
      pace: { why: explain(r, now, max, by), keepPercent: by.keep, keepWeekPercent: by.keepWeek, toChange: "save_settings, keep for the window of hours and keepWeek for the week: a larger number leaves the applicant more, a smaller one makes research faster" } } : {}) };
}
