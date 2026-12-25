// What the researcher sees and may do, its trials, the base branch, the thread. Evaluations
// are in evaluations.ts, GitHub in shared/repo.ts. None can be called from outside: a research session
// reaches these only through researcher.ts. What it may never see, a held-out form, observation or run, is left out here.
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type QueryCtx } from "../shared/functions";
import type { Doc, Id } from "../_generated/dataModel";
import { currentVersion, nameOf, post, queueRun, report, researcher } from "../shared/lib";
import { listingClosed, reread } from "./incidents";
import { researchLeft, researchOn } from "../shared/costs";
import { formFor, givesAway } from "../shared/forms";
import type { FillScore } from "../shared/types";

/** The base branch's commit, as the core read it from GitHub: the current version. */
export const setBase = internalMutation({
  args: { sha: v.string() },
  handler: async (ctx, { sha }) => {
    const b = await ctx.db.query("base").first();
    if (!b) await ctx.db.insert("base", { sha });
    else if (b.sha !== sha) {
      await ctx.db.patch("base", b._id, { sha });
      await post(ctx, "core", `The base branch moved to ${sha.slice(0, 10)}: that is the current version now.`);
      await reread(ctx, sha); // each open incident's form, once
    }
  },
});

// ---- Fixed rule 3: no applicant data in anything the researcher owns. ----

/** The applicant's own strings (profile, answers, document names, where they are applying), for the check of every candidate. */
export const applicantStrings = internalQuery({
  args: {},
  handler: async (ctx) => {
    const out: string[] = [];
    for (const a of await ctx.db.query("applicant").collect()) out.push(...Object.values(a.profile));
    for (const app of await ctx.db.query("applications").collect()) {
      out.push(...givesAway(app.url));
      for (const val of Object.values(app.answers ?? {})) out.push(...(Array.isArray(val) ? val : [String(val)]));
    }
    for (const d of await ctx.db.query("documents").collect()) out.push(d.name);
    return out;
  },
});

// ---- What the researcher sees: everything but the held-out set and applicants' own runs. ----
// An applicant's fill carries their answers in its recording and logs; the researcher sees only runs on test packets.
const researcherSees = (r: Doc<"runs">) => !r.holdout && !r.applicationId;

const visibleRun = ({ secret: _s, files, ...r }: Doc<"runs">) => ({ ...r, files: files.map((f) => f.name) });
const heldOutNumber = (e: Doc<"evaluations">) => (e.scores?.heldOut ? e.scores.heldOut.candidate - e.scores.heldOut.current : undefined);
const visibleEvaluation = ({ scores, forms: _f, steps: _s, ...e }: Doc<"evaluations">, open: Set<string>) => ({
  ...e, forms: _f.filter((f) => open.has(f)),
  scores: scores && { screen: scores.screen, visible: scores.visible, heldOut: heldOutNumber({ scores } as Doc<"evaluations">) },
});

export const view = internalQuery({
  args: {},
  handler: async (ctx) => {
    const forms = (await ctx.db.query("forms").collect()).filter((f) => !f.holdout);
    const open = new Set<string>(forms.map((f) => f._id));
    return {
      status: { now: Date.now(), dayLeftUsd: await researchLeft(ctx), current: await currentVersion(ctx),
        heldOutForms: (await ctx.db.query("forms").collect()).filter((f) => f.holdout && !f.closed).length },
      forms: forms.map((f) => ({ id: f._id, url: f.url, system: f.system, closed: f.closed })),
      runs: (await ctx.db.query("runs").collect()).filter(researcherSees).map(visibleRun),
      observations: (await ctx.db.query("observations").collect()).filter((o) => open.has(o.formId)),
      evaluations: (await ctx.db.query("evaluations").collect()).map((e) => visibleEvaluation(e, open)),
      sessions: (await ctx.db.query("research").collect()).map((s) => ({ id: s._id, name: nameOf(s._id), incident: s.incidentId, version: s.version, model: s.model, reasoning: s.reasoning, at: s._creationTime, endedAt: s.endedAt, costUsd: s.costUsd, outcome: s.outcome, files: (s.files ?? []).map((f) => f.name) })),
      thread: (await ctx.db.query("thread").collect()).map((m) => ({ at: m._creationTime, author: m.author, text: m.text })),
    };
  },
});

export const runFiles = internalQuery({
  args: { runId: v.id("runs") },
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (!run || !researcherSees(run)) throw new ConvexError("no such run");
    return Promise.all(run.files.map(async (f) => ({ name: f.name, url: await ctx.storage.getUrl(f.storageId) })));
  },
});

/** What happened since a time, to wake the researcher: visible runs ended, evaluations ended, others' posts. */
export const events = internalQuery({
  args: { since: v.number(), session: v.id("research") },
  handler: async (ctx, { since, session }) => {
    const out: { at: number; text: string }[] = [];
    for (const r of await ctx.db.query("runs").withIndex("by_ended_at", (q) => q.gt("endedAt", since)).collect())
      if (researcherSees(r)) {
        const what = `${r.trial ? "trial " : r.evaluationId ? `evaluation ${r.evaluationId} ${r.side} ` : ""}${r.kind} ${r._id}`;
        const res = r.result as FillScore | undefined;
        out.push({ at: r.endedAt!, text: r.status === "failed" ? `${what} failed: ${(r.error ?? r.coreError ?? "").split("\n")[0].slice(0, 300)}`
          : `${what} done${res ? `: pass ${res.pass}, matched ${res.matched.toFixed(2)}, outside edits ${res.outsideEdits}, broken readers ${res.brokenReaders}` : ""}` });
      }
    for (const e of await ctx.db.query("evaluations").withIndex("by_ended_at", (q) => q.gt("endedAt", since)).collect())
      out.push({ at: e.endedAt!, text: `evaluation ${e._id} ${e.status}: ${e.verdict?.kept ? "KEPT" : "not kept"}. ${e.verdict?.reasons.join("; ") ?? ""}` });
    for (const m of await ctx.db.query("thread").withIndex("by_creation_time", (q) => q.gt("_creationTime", since)).collect())
      if (m.author !== researcher(session)) out.push({ at: m._creationTime, text: `${m.author}: ${m.text}` });
    return { events: out.sort((a, b) => a.at - b.at) };
  },
});

// ---- What the researcher may do. ----

export const say = internalMutation({
  args: { text: v.string(), session: v.id("research") },
  handler: async (ctx, { text, session }) => { await post(ctx, researcher(session), text); },
});

/** A problem in the sealed core, for the owner: the way the core gets fixed. */
export const reportProblem = internalMutation({
  args: { text: v.string(), session: v.id("research") },
  handler: async (ctx, { text, session }) => { await report(ctx, researcher(session), text); },
});

export const addForm = internalMutation({
  args: { url: v.string() },
  handler: async (ctx, { url }) => {
    const id = await formFor(ctx, url);
    const form = (await ctx.db.get(id))!;
    return form.holdout ? { heldOut: true } : { id, heldOut: false };
  },
});

export const closeForm = internalMutation({
  args: { formId: v.id("forms"), reason: v.string() },
  handler: async (ctx, { formId, reason }) => {
    const form = await ctx.db.get(formId);
    if (!form || form.holdout) throw new ConvexError("no such form");
    await ctx.db.patch("forms", formId, { closed: reason });
    await listingClosed(ctx, formId, reason);
  },
});

export async function visibleForm(ctx: QueryCtx, formId: Id<"forms">) {
  const form = await ctx.db.get(formId);
  if (!form || form.holdout) throw new ConvexError(`no such form: ${formId}`);
  return form;
}

/** For a fill trial: the latest observation of the form by this version, else by the current one. */
export const trialObservation = internalQuery({
  args: { version: v.string(), formId: v.id("forms") },
  handler: async (ctx, { version, formId }) => {
    await visibleForm(ctx, formId);
    for (const ver of [version, await currentVersion(ctx)]) {
      const o = await ctx.db.query("observations").withIndex("by_form_version", (q) => q.eq("formId", formId).eq("version", ver)).order("desc").first();
      if (o) return { observationId: o._id, questions: o.questions };
    }
    return null;
  },
});

/** Run a version once on a visible form, to look. Kept and visible, never scored. */
export const trial = internalMutation({
  args: { version: v.string(), kind: v.union(v.literal("survey"), v.literal("fill")), formId: v.id("forms"),
    observationId: v.optional(v.id("observations")), testPacketId: v.optional(v.id("testPackets")) },
  handler: async (ctx, { ...run }) => {
    await visibleForm(ctx, run.formId);
    return queueRun(ctx, { ...run, holdout: false, trial: true, why: "research" });
  },
});

export const testPacket = internalQuery({
  args: { formId: v.id("forms"), schema: v.string() },
  handler: async (ctx, { formId, schema }) => {
    return (await ctx.db.query("testPackets").withIndex("by_schema", (q) => q.eq("formId", formId).eq("schema", schema)).first())?._id ?? null;
  },
});

export const saveTestPacket = internalMutation({
  args: { formId: v.id("forms"), schema: v.string(), evaluationId: v.optional(v.id("evaluations")),
    answers: v.any(), files: v.record(v.string(), v.id("_storage")) },
  handler: async (ctx, { ...tp }) => { return ctx.db.insert("testPackets", tp); },
});

export const pick = (s: FillScore): FillScore => ({ pass: s.pass, matched: s.matched, outsideEdits: s.outsideEdits,
  brokenReaders: s.brokenReaders, unpreparedRequired: s.unpreparedRequired, unobservedControls: s.unobservedControls });

/** For the owner: the whole state at a glance, held-out set included, and the reports. */
export const ownerStatus = internalQuery({
  args: {},
  handler: async (ctx) => {
    const forms = await ctx.db.query("forms").collect();
    const url = new Map(forms.map((f) => [f._id, f.url]));
    return {
      research: { on: await researchOn(ctx), dayLeftUsd: await researchLeft(ctx) },
      forms: forms.map((f) => ({ id: f._id, url: f.url, system: f.system, holdout: f.holdout, closed: f.closed })),
      runs: (await ctx.db.query("runs").collect()).map((r) => ({ id: r._id, kind: r.kind, status: r.status, form: url.get(r.formId), version: r.version.slice(0, 10),
        trial: !!r.trial, evaluation: r.evaluationId, side: r.side, error: (r.error ?? r.coreError)?.slice(0, 300), core: !!r.coreError,
        result: r.result && pick(r.result) })),
      evaluations: await ctx.db.query("evaluations").collect(),
      base: await currentVersion(ctx).catch(() => null),
      thread: (await ctx.db.query("thread").collect()).map((m) => `${m.author}: ${m.text}`),
      reports: (await ctx.db.query("reports").collect()).map((r) => `${r.from}: ${r.text}`),
    };
  },
});
