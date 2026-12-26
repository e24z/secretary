// How many research sessions may run, by how the model is paid for.
//
//   An API key       as many as the applicant allows; dollars are the limit (costs.ts).
//   A ChatGPT plan   only as many as use quota the owner looks set to leave unused. The model's own answers say what is used of each window
//                    (limit.ts), so Secretary asks before it starts anything (`lookFirst`). It goes by the "reserve": the share of the
//                    window that has passed less the share of quota used. Without a recent reading, one session at a time.
//
// Either way, once the model's account says it is at a limit, research pauses and nothing is started for it until the limit should be over.
// What the applicant asked for is never held back here.
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { signedIn } from "./chatgpt";
import { keep, lapsed, loginArgs } from "./codex";
import { inference } from "./chatgpt";
import { httpAction, internalAction, internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./functions";
import { limitWords, probe, type Limit, type Window } from "./limit";
import { currentVersion, post, report } from "./lib";
import { researchConfig } from "./repo";

/** Whether model calls use a ChatGPT plan: signed in here, or INFERENCE_BASE_URL is an endpoint in front of one (INFERENCE_PLAN=chatgpt). */
export const onPlan = async (ctx: QueryCtx) => process.env.INFERENCE_PLAN === "chatgpt" || await signedIn(ctx);

// ---- What is used ----

export interface Reading { at: number; windows: Window[] }

const LOOK_MS = 10 * 60_000, FRESH_MS = 25 * 60_000; // one comes every 10 minutes while it matters, so this allows for one to be missed
const SILENT_MS = 4 * 3_600_000; // to ask again where the answers don't say
const DAY = 24 * 60;
const STEP = 10, LONG_STEP = 2; // reserve for each session, in points: of a window of hours, and of a week if that is all there is. First guesses.

// Pace as CodexBar works it out, whose words "in reserve" and "in deficit" are (MIT, https://github.com/steipete/CodexBar, UsagePace.swift): an even
// use of the window, against what is used. It too says nothing of a window's first 3%, when one call can look like a deficit, and calls 2 points either way on pace.
const EARLY = 3, ON_PACE = 2;

/** The share of the window that has passed, in points. */
const passed = (w: Window, now: number) => Math.min(100, Math.max(0, 100 * (1 - (w.resetsAt - now) / (w.minutes * 60_000))));
/** Points of quota in reserve: negative when more is used than an even use of the window would have. */
export const reserve = (w: Window, now: number) => now >= w.resetsAt ? 0 : passed(w, now) - w.used; // it has started again since
export const inDeficit = (w: Window, now: number) => now < w.resetsAt && passed(w, now) >= EARLY && reserve(w, now) < -ON_PACE;

/** How many sessions a plan has room for, up to `max`. */
export function room(reading: Reading | null, now: number, max: number): number {
  const one = Math.min(1, max);
  if (!reading?.windows.length) return one;
  const recent = now - reading.at < FRESH_MS, long = reading.windows.filter((w) => w.minutes >= DAY), short = reading.windows.filter((w) => w.minutes < DAY);
  // An old reading of the week still counts, as it was, until that week is over.
  if (long.some((w) => now < w.resetsAt && inDeficit(w, recent ? now : reading.at))) return 0;
  if (!recent) return one;
  const [by, step] = short.length ? [short, STEP] : [long, LONG_STEP];
  return Math.max(0, Math.min(max, ...by.map((w) => Math.floor(reserve(w, now) / step + 1e-9))));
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
    await probe(base, (await researchConfig(version)).model, headers, (w) => { windows = w; });
    if (windows) await ctx.runMutation(internal.shared.quota.save, { at: Date.now(), windows });
  },
});

/** Where src/plan.ts sends them. */
export const address = internalQuery({ args: {}, handler: async () => `${process.env.CONVEX_SITE_URL}/plan` });

// ---- The limit itself ----

const FIRST_MS = 15 * 60_000, MOST_MS = 4 * 3_600_000;

/** The account said it is at a limit. Look again when it should be over, or at growing intervals: a look is one refused request. */
export async function pause(ctx: MutationCtx, limit: Limit) {
  const now = Date.now(), before = await ctx.db.query("pause").first(), tries = (before?.tries ?? 0) + 1;
  const wait = limit.resetsAt && limit.resetsAt > now ? limit.resetsAt + 60_000 - now : FIRST_MS * 2 ** Math.min(tries - 1, 10);
  const next = { why: limitWords(limit), until: now + Math.min(MOST_MS, wait), tries };
  if (before) await ctx.db.patch("pause", before._id, next);
  else {
    await ctx.db.insert("pause", next);
    if (limit.kind === "money") await report(ctx, "core", `Research is paused: ${next.why}. It starts again by itself once the account can pay.`);
    else await post(ctx, "core", `Research is paused: ${next.why}.`);
  }
}

/** The pause, if there is one. `over`: it is time to look whether the limit is. */
export async function paused(ctx: QueryCtx) {
  const p = await ctx.db.query("pause").first();
  return p && { why: p.why, until: p.until, over: p.until <= Date.now() };
}

/** The model answered. */
export const works = internalMutation({
  args: {},
  handler: async (ctx) => {
    const p = await ctx.db.query("pause").first();
    if (p) { await ctx.db.delete("pause", p._id); await post(ctx, "core", "Research goes on: the model answers again."); }
  },
});

// ---- What follows ----

/** How many research sessions may run now, of the `max` the applicant allows. */
export async function sessionsNow(ctx: QueryCtx, max: number) {
  const p = await paused(ctx);
  if (await lapsed(ctx)) return 0;
  if (p) return p.over ? Math.min(1, max) : 0; // one goes first, to look
  return await onPlan(ctx) ? room(await latest(ctx), Date.now(), max) : max;
}

/** Which of Secretary's own runs may start: a researcher's trials go on while its session does, but the rest wait while the plan is in deficit. */
export async function testsNow(ctx: QueryCtx): Promise<"all" | "trials" | "none"> {
  const p = await paused(ctx), now = Date.now();
  if ((p && !p.over) || await lapsed(ctx)) return "none";
  const r = await onPlan(ctx) ? await latest(ctx) : null;
  return r && now - r.at < FRESH_MS && r.windows.some((w) => inDeficit(w, now)) ? "trials" : "all";
}

/** For the owner's agent (costs.ts): the plan's quota as last heard, and any pause. */
export async function quotaView(ctx: QueryCtx) {
  const r = await latest(ctx), p = await paused(ctx), now = Date.now(), iso = (at: number) => new Date(at).toISOString();
  return { ...(p ? { paused: { because: p.why, looksAgainAt: iso(p.until) } } : {}),
    ...(await lapsed(ctx) ? { codexLogin: "ended, or not sent yet: nothing can use the model until the machine it is on sends a new one" } : {}),
    ...(await onPlan(ctx) ? { chatgptPlan: r?.windows.length ? { readAt: iso(r.at), recent: now - r.at < FRESH_MS,
      windows: r.windows.map((w) => ({ hours: Math.round(w.minutes / 60), usedPercent: Math.round(w.used), inReservePercent: Math.round(reserve(w, now)), resetsAt: iso(w.resetsAt) })) }
      : "no reading yet of what is used, so one research agent at a time" } : {}) };
}
