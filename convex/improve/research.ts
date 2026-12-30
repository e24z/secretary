// Research sessions: short-lived researchers, each on one incident (incidents.ts) that it chooses. Once a minute (`tidy`), if
// Secretary has its GitHub App (RESEARCHER_APP_KEY) and while fewer are running than the applicant allows (`sessionLimit`), the core starts one for
// each incident that is free. The researcher reads the board (`board`: what is open, how urgent, who is on what) and claims one
// (`claim`), which is refused if another session has it, a fix for it is being tested, or it is resting. The session runs in
// a box of its own (src/session.ts) and reaches the core at researcher.ts. It ends when
// the researcher stops, when its spending limit (SESSION_USD, counted by pi), the day's (RESEARCH_DAY_USD, shared/costs.ts) or
// time limit (SESSION_MIN) is reached, or when its box stops reporting; the box sees that it ended, keeps its files
// here, and closes. Before its box starts, the model is asked whether its account is at a limit; if it is, or becomes so during
// a session, research pauses (shared/quota.ts, which also says how many sessions a ChatGPT plan has room for). After each session
// its incident rests, longer each time, so one form nobody can fix does not take everything, except when the model's limit ended it; a new version reading the form, or the listing closing, ends the incident.
import { dayLimit, ofSession, researchLeft, sessionLimit } from "../shared/costs";
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, type MutationCtx, type QueryCtx } from "../shared/functions";
import { limitArg, limitWords } from "../shared/limit";
import { lookFirst, onPlan, pause, paused, sessionsNow, slow } from "../shared/quota";
import { researches } from "../shared/repo";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { byNeed, isPrivate, stuck, TRIES_BEFORE_TELLING } from "./incidents";
import { beingTested } from "./evaluations";
import { currentVersion, nameOf, post, randomToken, researcher } from "../shared/lib";

const REST_MS = 20 * 60_000, REST_MAX_MS = 24 * 3_600_000;
const MERGE_MS = 5 * 60_000; // it takes seconds; after this, something went wrong
const WORTHWHILE_USD = 1; // with less than this left of the day's limit, a session would end before it got anywhere
const tokens = v.object({ input: v.number(), cached: v.number(), output: v.number() });

const running = (ctx: QueryCtx) => ctx.db.query("research").withIndex("by_status", (q) => q.eq("status", "running")).collect();

/** Every open incident, by need, and what keeps a session from claiming it, if anything does. */
async function incidents(ctx: QueryCtx) {
  const on = new Map((await running(ctx)).flatMap((s) => s.incidentId ? [[s.incidentId, s] as const] : []));
  const open = await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", "open")).collect();
  const out = [];
  for (const { inc, waiting } of await byNeed(ctx, open)) {
    const form = (await ctx.db.get(inc.formId))!;
    if (form.closed) continue;
    const session = on.get(inc._id);
    let not = session ? `${nameOf(session._id)} is working on it` : await beingTested(ctx, inc._id) ? "a fix for it is being tested"
      : inc.restUntil !== undefined ? `resting until ${new Date(inc.restUntil).toISOString()}, after ${inc.sessions} session(s)` : null; // until `tidy` ends the rest
    const last = not ? null : await ctx.db.query("evaluations").withIndex("by_incident", (q) => q.eq("incidentId", inc._id)).order("desc").first();
    if (last?.verdict?.kept && last.endedAt! > Date.now() - MERGE_MS) not = "a fix for it passed its test, and is going live";
    out.push({ inc, form, waiting, session, not });
  }
  return out;
}

/** Start a session, in its box, if fewer than `max` are running and there is an incident for it to claim. */
export async function start(ctx: MutationCtx, max: number) {
  const now = await running(ctx);
  if (now.length >= max) return null;
  const left = await researchLeft(ctx);
  if (left < WORTHWHILE_USD) return null; // the day's limit
  const free = (await incidents(ctx)).filter((i) => !i.not).length;
  if (free <= now.filter((s) => !s.incidentId).length) return null; // those still choosing will take them
  // One that ended without claiming anything (its box failed, or it found nothing worth doing) would only be followed by another.
  if ((await ctx.db.query("research").order("desc").take(10)).some((s) => !s.incidentId && (s.endedAt ?? 0) > Date.now() - REST_MS)) return null;
  const secret = randomToken();
  const id = await ctx.db.insert("research", { status: "running", heartbeat: Date.now(), costUsd: 0, tokens: { input: 0, cached: 0, output: 0 },
    secret, limitUsd: Math.min(Number(process.env.SESSION_USD ?? 5), await onPlan(ctx) ? Infinity : left), until: Date.now() + Number(process.env.SESSION_MIN ?? 50) * 60_000, files: [] });
  await post(ctx, "core", `Research session ${id} started: ${nameOf(id)}.`);
  if (process.env.SECRETARY_IMAGE) await ctx.scheduler.runAfter(0, internal.shared.boxes.session, { id, secret, version: await currentVersion(ctx) });
  return { id, secret };
}

/** What a researcher chooses from. `urgent` is all it is told of an application waiting on the form. */
export const board = internalQuery({
  args: {},
  handler: async (ctx) => {
    const thread = await ctx.db.query("thread").order("desc").take(500);
    return Promise.all((await incidents(ctx)).map(async ({ inc, form, waiting, session, not }) => {
      const before = await ctx.db.query("research").withIndex("by_incident", (q) => q.eq("incidentId", inc._id)).order("desc").take(5);
      return { id: inc._id, kind: inc.kind ?? "survey", formId: form._id, url: form.url, system: form.system, private: await isPrivate(ctx, inc), issue: inc.issue ?? null,
        problem: inc.problem, urgent: waiting, failures: inc.failures, openedAt: new Date(inc._creationTime).toISOString(), sessions: inc.sessions ?? 0,
        free: !not, ...(not ? { why: not } : {}),
        ...(session ? { lastSaid: thread.find((m) => m.author === researcher(session._id))?.text ?? null } : {}),
        earlier: before.filter((s) => s.status === "ended").map((s) => s.outcome) };
    }));
  },
});

/** What is being fixed, for the applicant's agent: each open incident, who is on it, problems in the core that they can't fix, and what was closed in the last week. */
export const repairs = internalQuery({
  args: {},
  handler: async (ctx) => {
    const thread = await ctx.db.query("thread").order("desc").take(500), when = (at: number) => new Date(at).toISOString();
    const what = async (inc: Doc<"incidents">) => ({ form: (await ctx.db.get(inc.formId))!.url, broke: inc.kind === "fill" ? "filling the form" : "reading the form" });
    const open = await Promise.all((await incidents(ctx)).map(async ({ inc, session, not }) => {
      const before = (await ctx.db.query("research").withIndex("by_incident", (q) => q.eq("incidentId", inc._id)).order("desc").take(5)).filter((s) => s.status === "ended");
      const pr = (await ctx.db.query("evaluations").withIndex("by_incident", (q) => q.eq("incidentId", inc._id)).order("desc").first())?.pr;
      return { ...await what(inc), since: when(inc._creationTime), problem: inc.problem, now: not ?? "waiting for an agent",
        ...(session ? { agent: { name: nameOf(session._id), since: when(session._creationTime), lastSaid: thread.find((m) => m.author === researcher(session._id))?.text ?? null } } : {}),
        agentsSoFar: inc.sessions ?? 0, earlier: before.map((s) => s.outcome), ...(inc.stuck ? { stuck: inc.stuck } : {}), ...(pr ? { pullRequest: pr } : {}), ...(inc.issue ? { issue: inc.issue } : {}) };
    }));
    for (const inc of await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", "rereading")).collect())
      open.push({ ...await what(inc), since: when(inc._creationTime), problem: inc.problem, now: "Secretary changed since, and is reading the form again", agentsSoFar: inc.sessions ?? 0, earlier: [] });
    const closed = (await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", "closed")).order("desc").take(50)).filter((i) => (i.closedAt ?? 0) > Date.now() - 7 * 86_400_000);
    const working = await running(ctx), max = await sessionLimit(ctx), left = await researchLeft(ctx), held = await paused(ctx), room = await sessionsNow(ctx, max);
    const reports = (await ctx.db.query("reports").order("desc").take(20)).filter((r) => r._creationTime > Date.now() - 7 * 86_400_000);
    return { open, needAPerson: reports.map((r) => ({ at: when(r._creationTime), problem: r.text.slice(0, 500) })), closedThisWeek: await Promise.all(closed.map(async (i) => ({ ...await what(i), at: when(i.closedAt!), because: i.resolution ?? null }))),
      agents: { working: working.length, mostAtOnce: max, startByThemselves: !researches() ? "no: research is off, and stays off until the applicant asks for it (AGENTS.md, \"The research agent\")" : max === 0 ? "no: they are set to 0"
        : left < WORTHWHILE_USD ? "not until some of the day's spending limit is free again" : held ? `not now: ${held.why}; Secretary looks again by itself at ${when(held.until)}`
        : room === 0 ? "not now: the ChatGPT plan has too little in reserve beyond what is kept for the applicant; get_spending says why, and how to change it" : "yes, when something breaks",
        ...(researches() && max > 0 ? { whyItCanBeSlow: await slow(ctx, dayLimit()) } : {}) } };
  },
});

/** The session takes this incident, and keeps it until it ends. A mutation is one step, so two sessions cannot both have it. */
export const claim = internalMutation({
  args: { id: v.id("research"), incident: v.string(), why: v.string() },
  handler: async (ctx, { id, incident, why }) => {
    const s = (await ctx.db.get(id))!;
    if (s.status !== "running") throw new ConvexError("this session has ended");
    if (s.incidentId) throw new ConvexError(`this session already has incident ${s.incidentId}; a session works on one`);
    const it = (await incidents(ctx)).find((i) => i.inc._id === incident);
    if (!it) throw new ConvexError("no such open incident");
    if (it.not) throw new ConvexError(`not free: ${it.not}. Choose another`);
    await ctx.db.patch("research", id, { incidentId: it.inc._id });
    await ctx.db.patch("incidents", it.inc._id, { sessions: (it.inc.sessions ?? 0) + 1 });
    await post(ctx, researcher(id), `Claimed incident ${it.inc._id} (${it.form.url}): ${why}`);
  },
});

/** The session's incident, as the researcher sees it: public facts only, and what earlier sessions on it reported. */
export async function brief(ctx: QueryCtx, s: Doc<"research">) {
  if (!s.incidentId) return { id: s._id, name: nameOf(s._id), incident: null, issue: null };
  const inc = (await ctx.db.get(s.incidentId))!;
  const form = (await ctx.db.get(inc.formId))!;
  const earlier = (await ctx.db.query("research").withIndex("by_incident", (q) => q.eq("incidentId", inc._id)).collect())
    .filter((x) => x._id !== s._id).map((x) => ({ id: x._id, name: nameOf(x._id), endedAt: x.endedAt, costUsd: x.costUsd, outcome: x.outcome }));
  return { id: s._id, name: nameOf(s._id), incident: inc._id, status: inc.status, kind: inc.kind ?? "survey", formId: inc.formId, url: form.url, system: form.system, private: await isPrivate(ctx, inc), issue: inc.issue ?? null,
    problem: inc.problem, failingVersion: inc.version, failures: inc.failures, earlierSessions: earlier };
}

/** The running session a token (`<id>.<secret>`) belongs to, with its brief, its spend and its limits; null for any other. */
export const byToken = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const [id, secret] = token.split("."), known = ctx.db.normalizeId("research", id);
    const s = known && (await ctx.db.get(known));
    if (!s || !secret || s.secret !== secret || s.status !== "running") return null;
    return { ...(await brief(ctx, s)), spentUsd: Number(s.costUsd.toFixed(3)), limitUsd: s.limitUsd, endsAt: new Date(s.until!).toISOString() };
  },
});

/** What pi has counted so far. The spending limit ends the session. */
export const spent = internalMutation({
  args: { id: v.id("research"), costUsd: v.number(), tokens },
  handler: async (ctx, { id, ...spend }) => {
    const s = (await ctx.db.get(id))!;
    if (s.status !== "running") return;
    if (spend.costUsd >= s.limitUsd!) return end(ctx, s, `spending limit ($${s.limitUsd!.toFixed(2)}) reached`, spend);
    await ctx.db.patch("research", id, spend);
    if (await researchLeft(ctx) <= 0) await end(ctx, s, "the day's spending limit reached", spend);
  },
});

/** The researcher stopped, with its summary. */
export const stop = internalMutation({
  args: { id: v.id("research"), summary: v.string() },
  handler: async (ctx, { id, summary }) => {
    const s = (await ctx.db.get(id))!;
    if (s.status === "running") await end(ctx, s, `stopped: ${summary}`);
  },
});

export const files = internalQuery({
  args: { id: v.id("research") },
  handler: async (ctx, { id }) => Promise.all(((await ctx.db.get(id))?.files ?? []).map(async (f) => ({ name: f.name, url: await ctx.storage.getUrl(f.storageId) }))),
});

// ---- For the session's box, which holds the session's secret. ----

const box = { id: v.id("research"), secret: v.string() };
async function boxAuth(ctx: QueryCtx, { id, secret }: { id: Id<"research">; secret: string }) {
  const s = await ctx.db.get(id);
  if (!s?.secret || s.secret !== secret) throw new ConvexError("bad session secret");
  return s;
}

/** The box is alive. Answers whether its session still runs. */
export const heartbeat = mutation({
  args: box,
  handler: async (ctx, args) => {
    const s = await boxAuth(ctx, args);
    if (s.status === "running") await ctx.db.patch("research", s._id, { heartbeat: Date.now() });
    return s.status === "running";
  },
});

/** What the session runs on, as its box found it before the researcher started. */
export const runsOn = mutation({
  args: { ...box, version: v.string(), model: v.string(), reasoning: v.string() },
  handler: async (ctx, { version, model, reasoning, ...args }) => {
    const s = await boxAuth(ctx, args);
    await ctx.db.patch("research", s._id, { version, model, reasoning });
  },
});

export const uploadUrl = mutation({
  args: box,
  handler: async (ctx, args) => { await boxAuth(ctx, args); return ctx.storage.generateUploadUrl(); },
});

/** Files are only added, also after the session ended: its box keeps its log and recording last. */
export const addFile = mutation({
  args: { ...box, name: v.string(), storageId: v.id("_storage") },
  handler: async (ctx, { name, storageId, ...args }) => {
    const s = await boxAuth(ctx, args);
    await ctx.db.patch("research", s._id, { files: [...(s.files ?? []), { name, storageId }] });
  },
});

/** The researcher's program ended without the researcher stopping. */
export const finish = mutation({
  args: { ...box, outcome: v.string() },
  handler: async (ctx, { outcome, ...args }) => {
    const s = await boxAuth(ctx, args);
    if (s.status === "running") await end(ctx, s, outcome);
  },
});

/** Before its box started, the model's account turned out to be at a limit: as if the session had never been. */
export const notStarted = internalMutation({
  args: { id: v.id("research"), limit: limitArg },
  handler: async (ctx, { id, limit }) => {
    const s = await ctx.db.get(id);
    if (s?.status !== "running" || s.incidentId) return;
    await ctx.db.delete("research", id);
    await pause(ctx, limit);
  },
});

/** The account reached a limit during the session. That says nothing about its incident, which does not rest. */
export const atLimit = mutation({
  args: { ...box, limit: limitArg },
  handler: async (ctx, { limit, ...args }) => {
    const s = await boxAuth(ctx, args);
    if (s.status !== "running") return;
    await end(ctx, s, limitWords(limit), undefined, false);
    await pause(ctx, limit);
  },
});

async function end(ctx: MutationCtx, s: Doc<"research">, outcome: string, spend?: { costUsd: number; tokens: Doc<"research">["tokens"] }, rests = true) {
  await ctx.db.patch("research", s._id, { status: "ended", endedAt: Date.now(), outcome, ...spend });
  await ofSession(ctx, { ...s, ...spend });
  if (s.quota) await ctx.scheduler.runAfter(0, internal.shared.quota.look, { version: s.version ?? await currentVersion(ctx), session: s._id }); // to see what it took
  const said = `ended ($${(spend?.costUsd ?? s.costUsd).toFixed(2)}): ${outcome.slice(0, 500)}`;
  const inc = s.incidentId && await ctx.db.get(s.incidentId);
  if (!inc) { await post(ctx, "core", `${nameOf(s._id)}, which had claimed no incident, ${said}`); return; }
  const rest = Math.min(REST_MAX_MS, REST_MS * 2 ** Math.max(0, (inc.sessions ?? 1) - 1));
  if (!rests) await ctx.db.patch("incidents", inc._id, { sessions: Math.max(0, (inc.sessions ?? 1) - 1) });
  else if (inc.status !== "closed") await ctx.db.patch("incidents", inc._id, { restUntil: Date.now() + rest });
  await post(ctx, "core", `${nameOf(s._id)}, on incident ${inc._id}, ${said}`);
  if (rests && inc.status !== "closed" && (inc.sessions ?? 0) >= TRIES_BEFORE_TELLING && !await beingTested(ctx, inc._id))
    await stuck(ctx, inc, `Its agents have tried ${inc.sessions} times. The last one said: ${outcome.slice(0, 1000)}`);
}

const SILENT_MS = 3 * 60_000; // a session reports every 30 seconds

/** What time alone changes: a session past its time limit, or whose box stopped reporting, ends; an incident whose rest
 * is over can have its next session; and sessions start while there is room. */
export const tidy = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const s of await running(ctx)) {
      if (Date.now() > (s.until ?? 0)) await end(ctx, s, "time limit reached");
      else if (s.heartbeat < Date.now() - SILENT_MS) await end(ctx, s, "stopped reporting");
    }
    for (const i of await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", "open")).collect())
      if (i.restUntil !== undefined && i.restUntil <= Date.now()) await ctx.db.patch("incidents", i._id, { restUntil: undefined });
    if (!process.env.SECRETARY_IMAGE || !researches()) return;
    const most = await sessionLimit(ctx), work = most > 0 && ((await running(ctx)).length > 0 || (await researchLeft(ctx) >= WORTHWHILE_USD && (await incidents(ctx)).some((i) => !i.not)));
    if (work && await lookFirst(ctx)) return;
    const max = await sessionsNow(ctx, most);
    while (await start(ctx, max));
  },
});
