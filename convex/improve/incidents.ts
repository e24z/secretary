// One open survey and one open fill incident can coexist per form. Researchers choose between them (research.ts), and see first
// those an application waits on; which do is read from the applications, never kept here. A survey failure blocks applicants awaiting a reading, and successful reading resolves it.
// A fill failure comes from the test fill of a form just read (testfill.ts) or from the applicant's own, and can be investigated
// with synthetic data while the applicant answers, reviews or chooses a retry.
// A fix that passed its test closes a fill incident once it is merged, and so does the same test of the current version, if that can fill the form by now (evaluations.ts).
// When the agents get nowhere, whoever is applying on the form is told (`stuck`), once.
// Researchers get public facts only. GitHub, which anyone may read, is not told where the applicant is applying (`isPrivate`).
import { v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../shared/functions";
import type { Doc, Id } from "../_generated/dataModel";
import type { FillScore } from "../shared/types";
import { application } from "../apply/application";
import { NO_ONE_FIXING, publish, STUCK } from "../apply/events";
import { currentVersion, post, queueRun, report, surveyPending } from "../shared/lib";

/** Whether to keep an incident's form off GitHub: the applicant is applying there. Settled for good when its issue is opened. */
export const isPrivate = async (ctx: QueryCtx, inc: Doc<"incidents">) => inc.private ??
  await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", inc.formId)).first() !== null;

/** The form's incident that is not closed, if any. */
export async function incidentOf(ctx: QueryCtx, formId: Id<"forms">, kind: "survey" | "fill" = "survey") {
  for (const status of ["open", "rereading"] as const) {
    const candidates = await ctx.db.query("incidents").withIndex("by_form", (q) => q.eq("formId", formId).eq("status", status)).collect();
    const i = candidates.find((inc) => (inc.kind ?? "survey") === kind);
    if (i) return i;
  }
  return null;
}

const observing = async (ctx: QueryCtx, formId: Id<"forms">) =>
  (await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", formId)).collect()).filter((a) => a.state.kind === "observing");

/** Applications on the form that are neither submitted nor closed. */
export const liveApplications = async (ctx: QueryCtx, formId: Id<"forms">) =>
  (await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", formId)).collect()).filter((a) => a.state.kind !== "applied" && a.state.kind !== "closed");

/** Those an application waits on first, then the oldest: one being read, or, for a fill, any not yet submitted. */
export async function byNeed(ctx: QueryCtx, incidents: Doc<"incidents">[]) {
  const all = await Promise.all(incidents.map(async (inc) => ({ inc, waiting: (await (inc.kind === "fill" ? liveApplications : observing)(ctx, inc.formId)).length > 0 })));
  return all.sort((a, b) => Number(b.waiting) - Number(a.waiting) || a.inc._creationTime - b.inc._creationTime);
}

/**
 * The current version's survey of a form failed. Its incident opens, and the applications waiting on the form are told; or
 * it stays open, and they already know: from when it opened, or from when they were tracked.
 */
export async function surveyFailed(ctx: MutationCtx, run: Doc<"runs">, problem: string) {
  const form = (await ctx.db.get(run.formId))!;
  const waiting = await observing(ctx, run.formId);
  if (!publicAddress(form.url)) {
    await report(ctx, "core", "A failed survey has an address with private or unverified URL parameters.");
    for (const app of waiting) await publish(ctx, "formUnreadable", app._id, NO_ONE_FIXING);
    return;
  }
  const existing = await incidentOf(ctx, run.formId);
  const id = existing?._id ?? await ctx.db.insert("incidents", { formId: run.formId, kind: "survey", status: "open", version: run.version, problem, failures: 0 });
  const inc = (await ctx.db.get(id))!;
  await ctx.db.patch("incidents", id, { status: "open", version: run.version, problem, failures: inc.failures + 1 });
  if (!existing) for (const a of waiting) await publish(ctx, "formUnreadable", a._id);
  await post(ctx, "core", `Incident ${id}: the current version (${run.version.slice(0, 10)}) could not read form ${run.formId} (${form.url}). ${problem.slice(0, 500)}`);
}

/** Conservative admission for incident research, including opaque URL parameters and token-like paths.
 * Do not strip a query and claim the resulting address is the same form. */
function publicAddress(raw: string) {
  const url = new URL(raw);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
  // An employer's own page for a Greenhouse job names the public posting this way; any other parameter is refused.
  if (url.search && !/^\?gh_jid=\d+$/.test(url.search)) return false;
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return false; }
  if (/@|(?:^|\/)(?:token|secret|invite|session|auth)(?:\/|$)/i.test(path)) return false;
  // These systems' public postings have long human-readable title slugs, which can resemble opaque
  // tokens, so permit only the documented posting route shapes.
  if (url.hostname === "jobs.smartrecruiters.com" && /^\/[\w-]+\/\d{8,}-[a-z0-9-]+$/i.test(path)) return true;
  if (/^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/i.test(url.hostname)
    && /^\/[\w-]+\/job\/[\w-]+\/[\w-]+_R[\w-]+$/i.test(path)) return true;
  return !path.split("/").some((segment) => /^[a-z0-9_-]{40,}$/i.test(segment) && !/^\d+$/.test(segment));
}

/** A public-safe diagnosis from the sealed checker. Never copy a fill's errors, packet, handover, statuses or files. */
export function fillProblem(run: { error?: string; coreError?: string; result?: Partial<FillScore> }) {
  if (run.coreError) return "The sealed core could not complete the fill.";
  if (run.error) return "The fill execution ended before a review was available.";
  const result = run.result;
  if (!result) return "The fill ended without independent checker evidence.";
  if (result.pass !== 1 || result.matched !== 1 || result.outsideEdits !== 0 || result.unobservedControls !== 0 || result.brokenReaders !== 0 || result.unpreparedRequired !== 0)
    return "The independent checker found incomplete or incorrect filling.";
  return null;
}

/** A fill for the applicant, or the test fill before it, went wrong: its incident opens or stays open. Of a test fill they
 * did not ask for, they are told when the incident opens; of their own, by whoever ended it. */
export async function fillFailed(ctx: MutationCtx, run: Doc<"runs">, problem: string) {
  const form = (await ctx.db.get(run.formId))!;
  if (form.closed) return;
  if (!publicAddress(form.url)) {
    await report(ctx, "core", "A fill needs investigation, but its address contains private or unverified URL parameters; use the private run records.");
    return;
  }
  if (run.coreError) await report(ctx, "core", "A sealed-core error prevented an applicant fill. Investigate the private run records.");
  const existing = await incidentOf(ctx, run.formId, "fill");
  if (existing) {
    await ctx.db.patch("incidents", existing._id, { version: run.version, problem, lastFailureAt: Date.now(), failures: existing.failures + 1 });
  } else {
    await ctx.db.insert("incidents", { formId: run.formId, kind: "fill", status: "open", version: run.version, problem, lastFailureAt: Date.now(), failures: 1 });
    if (!run.applicationId) for (const app of await liveApplications(ctx, run.formId)) await publish(ctx, "testFillFailed", app._id);
  }
  await post(ctx, "core", `Fill incident on form ${run.formId}. ${problem}`);
}

/** A fill incident is over, as `because` says. Those who may still fill the form are told; a review that is open is left alone. */
export async function fillWorks(ctx: MutationCtx, formId: Id<"forms">, because: string) {
  if (!await incidentOf(ctx, formId, "fill")) return;
  await resolve(ctx, formId, because, "fill");
  for (const app of await liveApplications(ctx, formId))
    if (app.state.kind === "answering" || app.state.kind === "ready") await publish(ctx, "fillFixed", app._id);
}

export const TRIES_BEFORE_TELLING = 3; // sessions

/** Secretary is not getting anywhere with this by itself. Said once; its agents go on, ever less often. */
export async function stuck(ctx: MutationCtx, inc: Doc<"incidents">, why: string) {
  if (inc.stuck) return;
  await ctx.db.patch("incidents", inc._id, { stuck: why });
  await post(ctx, "core", `Incident ${inc._id} is stuck. ${why}`);
  for (const app of await liveApplications(ctx, inc.formId)) await publish(ctx, "fixStuck", app._id, `${STUCK} ${why}`);
}

/** Resolve either kind independently. Listing closure can resolve both. */
export async function resolve(ctx: MutationCtx, formId: Id<"forms">, resolution: string, kind: "survey" | "fill" = "survey") {
  const inc = await incidentOf(ctx, formId, kind);
  if (!inc) return;
  await ctx.db.patch("incidents", inc._id, { status: "closed", resolution, closedAt: Date.now() });
  await post(ctx, "core", `Incident ${inc._id} closed: ${resolution}.`);
}

/** A form's listing is gone, as a survey, an evaluation or a researcher found: everyone yet to apply is told, and its incidents close. */
export async function listingClosed(ctx: MutationCtx, formId: Id<"forms">, reason: string) {
  const apps = await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", formId)).collect();
  for (const app of apps.filter((a) => ["observing", "answering", "ready"].includes(a.state.kind))) {
    await application.send(ctx, app._id, { type: "LISTING_CLOSED" });
    await publish(ctx, "listingClosed", app._id);
  }
  await resolve(ctx, formId, `the listing closed: ${reason.slice(0, 200)}`);
  await resolve(ctx, formId, "the listing closed", "fill");
}

/** The current version changed: read each survey incident's form once with it. */
export async function reread(ctx: MutationCtx, version: string) {
  const open = [];
  for (const status of ["open", "rereading"] as const)
    open.push(...await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", status)).collect());
  for (const inc of open) {
    if (inc.kind === "fill" || inc.version === version) continue;
    if (!await surveyPending(ctx, inc.formId, version)) await queueRun(ctx, { kind: "survey", version, formId: inc.formId, why: "research" });
    await ctx.db.patch("incidents", inc._id, { status: "rereading" });
  }
}

/** Incidents not closed, in the order researchers see them: those an application waits on, then oldest. */
export const queue = internalQuery({
  args: {},
  handler: async (ctx) => {
    const open = [];
    for (const status of ["open", "rereading"] as const)
      open.push(...await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", status)).collect());
    return Promise.all((await byNeed(ctx, open)).map(async ({ inc: i, waiting }) => ({ id: i._id, formId: i.formId, url: (await ctx.db.get(i.formId))!.url, status: i.status, kind: i.kind ?? "survey",
      waiting, failures: i.failures, version: i.version, problem: i.problem, openedAt: i._creationTime,
      sessions: i.sessions ?? 0, restUntil: i.restUntil ?? null, issue: i.issue ?? null })));
  },
});

/**
 * What goes on each incident's issue, for issues.ts, which leaves more out of a private one. Survey problems come from a
 * public page. Fill problems are fixed summaries. Whether an application waits on it is left out.
 */
export const forIssues = internalQuery({
  args: {},
  handler: async (ctx) => {
    const out = [];
    for (const i of await ctx.db.query("incidents").collect()) {
      if (i.status === "closed" && !i.issue) continue;
      const form = (await ctx.db.get(i.formId))!;
      out.push({ id: i._id, status: i.status, kind: i.kind ?? "survey", url: form.url, system: form.system, version: i.version, problem: i.problem,
        failures: i.failures, sessions: i.sessions ?? 0, openedAt: i._creationTime,
        resolution: i.resolution ?? null, issue: i.issue ?? null, private: await isPrivate(ctx, i) });
    }
    return out;
  },
});

export const setIssue = internalMutation({
  args: { id: v.id("incidents"), issue: v.number(), private: v.boolean() },
  handler: async (ctx, { id, ...issue }) => { await ctx.db.patch("incidents", id, issue); },
});
