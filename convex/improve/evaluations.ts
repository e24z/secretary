// An evaluation: the candidate and the current version, side by side, at the same time, on the same forms,
// the same number of times, from the same test data. Never against an old run: forms close and sites change.
//
// Nothing waits for an evaluation. Each run that ends calls `advance`, which starts the next step when it was the last:
//   survey   each side surveys the form;
//   data     testdata.ts invents one person who answers each side's schema (one packet when they agree), and calls `prepared`;
//   fill     every repeat, a fill for each side, interleaved;
// and when every form is done the stage is decided. Two stages: the screen on the researcher's few forms, then, if not
// worse, the full stage, which is the exam: EXAM_FORMS of the open forms (`examForms`); both run afresh.
// A failure of a side's code scores its fills zero. A failure in the sealed core voids the evaluation and goes to the
// owner. The verdict is the keep rule's (improve/keep.ts), said on the pull request.
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../shared/functions";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { listingClosed } from "./incidents";
import { onGitHub } from "../shared/repo";
import { currentVersion, post, queueRun, report, sha256 } from "../shared/lib";
import { pick, visibleForm } from "./lab";
import { FIX_REPEATS, keep, keepFix, screen, sideScore, type ScoredFill } from "./keep";
import { schemaKey, type FillScore, type Question } from "../shared/types";
import { evaluationStage } from "../schema";

const MIN_REPEATS = 2;
const DATA_MS = 15 * 60_000;
const SCREEN_MAX = 5; // forms in a screen: few, so a bad candidate costs little
// The exam's size does not grow with the pool: each form is two surveys and, at 3 repeats, six fills.
const EXAM_FORMS = 10, EXAM_HELD_OUT = 3;
const SIDES = ["current", "candidate"] as const;
type Evaluation = Doc<"evaluations">;

/**
 * Evaluate a pull request's head (the core checked it: shared/repo.ts) against the current version, side by side.
 * The screen runs on the few visible forms the researcher chose, with the repeats it chose (at least MIN_REPEATS);
 * only a candidate not worse there goes on to the full stage.
 */
export const requestEvaluation = internalMutation({
  args: { candidate: v.string(), pr: v.optional(v.number()), note: v.string(), forms: v.array(v.id("forms")), repeats: v.number(),
    incidentId: v.optional(v.id("incidents")) },
  handler: async (ctx, { candidate, pr, note, forms, repeats, incidentId }) => {
    const current = await currentVersion(ctx);
    if (candidate === current) throw new ConvexError("that is the current version");
    if (incidentId) { // a session's evaluation: the core adds the incident's form and enough repeats; the fix rule decides
      const inc = (await ctx.db.get(incidentId))!;
      if (inc.status === "closed") throw new ConvexError("the incident is closed");
      forms = [inc.formId, ...forms.filter((f) => f !== inc.formId)].slice(0, SCREEN_MAX);
      repeats = Math.max(repeats, FIX_REPEATS);
    }
    if (repeats < MIN_REPEATS) throw new ConvexError(`at least ${MIN_REPEATS} repeats`);
    const chosen = await Promise.all([...new Set(forms)].map((f) => visibleForm(ctx, f)));
    if (!chosen.length || chosen.length > SCREEN_MAX) throw new ConvexError(`choose 1 to ${SCREEN_MAX} forms for the screen`);
    const shut = chosen.filter((f) => f.closed);
    if (shut.length) throw new ConvexError(`closed: ${shut.map((f) => f._id).join(", ")}`);
    const id = await ctx.db.insert("evaluations", { candidate, current, pr, note, stage: "screen", forms: chosen.map((f) => f._id), repeats, status: "running", incidentId });
    await startStage(ctx, id);
    const text = `Evaluation ${id} started: ${candidate.slice(0, 10)} (${note}). Screen on ${chosen.length} form(s), ${repeats} repeats; if not worse, the exam.`;
    await post(ctx, "core", text);
    return id;
  },
});

/**
 * The exam: EXAM_FORMS open forms, up to EXAM_HELD_OUT of them held out, of systems that also have a visible form. The incident's
 * form is always one. The rest go round the application systems in turn, its own first, so that each is tested before any is
 * tested twice. Which forms of a system come first is a shuffle fixed by the incident (or pull request): another incident gets
 * other forms, so the whole pool is covered over time, but asking again gets the same ones, not a luckier draw.
 */
export async function examForms(ctx: QueryCtx, e: Pick<Evaluation, "_id" | "incidentId" | "pr">) {
  const target = e.incidentId && (await ctx.db.get((await ctx.db.get(e.incidentId))!.formId));
  const seed = e.incidentId ?? e.pr ?? e._id;
  const open = (await ctx.db.query("forms").collect()).filter((f) => !f.closed && f._id !== target?._id);
  const place = new Map(await Promise.all(open.map(async (f) => [f._id, await sha256(`${seed} ${f._id}`)] as const)));
  const inTurn = (forms: Doc<"forms">[]) => {
    const systems = new Map<string, Doc<"forms">[]>();
    for (const f of forms.sort((a, b) => place.get(a._id)! < place.get(b._id)! ? -1 : 1)) systems.set(f.system, [...(systems.get(f.system) ?? []), f]);
    const order = [...systems.values()].sort((a, b) => Number(b[0].system === target?.system) - Number(a[0].system === target?.system));
    return Array.from({ length: Math.max(0, ...order.map((fs) => fs.length)) }, (_, i) => order.flatMap((fs) => fs.slice(i, i + 1))).flat();
  };
  const visible = inTurn(open.filter((f) => !f.holdout)), known = new Set([...visible, ...(target ? [target] : [])].map((f) => f.system));
  const heldOut = inTurn(open.filter((f) => f.holdout && known.has(f.system))).slice(0, EXAM_HELD_OUT);
  return [...(target ? [target] : []), ...visible.slice(0, EXAM_FORMS - heldOut.length - (target ? 1 : 0)), ...heldOut];
}

// ---- The steps. ----

const queueSide = (ctx: MutationCtx, e: Evaluation, holdout: boolean, run: Pick<Doc<"runs">, "kind" | "side" | "formId" | "repeat" | "observationId" | "testPacketId">) =>
  queueRun(ctx, { ...run, why: "research", evaluationId: e._id, stage: e.stage, holdout, version: run.side === "current" ? e.current : e.candidate });

async function startStage(ctx: MutationCtx, id: Id<"evaluations">) {
  const e = (await ctx.db.get(id))!;
  await ctx.db.patch("evaluations", id, { steps: Object.fromEntries(e.forms.map((f) => [f, "survey" as const])) });
  for (const formId of e.forms) {
    const { holdout } = (await ctx.db.get(formId))!;
    for (const side of SIDES) await queueSide(ctx, e, holdout, { side, kind: "survey", formId });
  }
  if (!e.forms.length) await decide(ctx, id);
}

/** The runs of the evaluation's present stage. */
const stageRuns = async (ctx: QueryCtx, e: Evaluation) =>
  (await ctx.db.query("runs").withIndex("by_evaluation", (q) => q.eq("evaluationId", e._id)).collect()).filter((r) => r.stage === e.stage);

/** A run of an evaluation ended: start the form's next step if it was the last of this one. */
export async function advance(ctx: MutationCtx, runId: Id<"runs">) {
  const run = (await ctx.db.get(runId))!;
  const e = run.evaluationId && (await ctx.db.get(run.evaluationId));
  if (!e || e.status !== "running") return;
  if (run.coreError) return voidIt(ctx, e, `run ${runId}: ${run.coreError}`);
  const { formId } = run;
  const runs = (await stageRuns(ctx, e)).filter((r) => r.formId === formId);
  if (runs.some((r) => r.status === "queued" || r.status === "running")) return;
  if (e.steps?.[formId] === "fill") return formDone(ctx, e, formId);
  if (runs.every((r) => r.closed)) { // both sides found the posting closed: neither side's failure
    await ctx.db.patch("forms", formId, { closed: runs[0].closed });
    await listingClosed(ctx, formId, runs[0].closed!);
    await ctx.db.patch("evaluations", e._id, { forms: e.forms.filter((f) => f !== formId) });
    return formDone(ctx, e, formId);
  }
  if (!(await schemas(ctx, e, formId)).length) return formDone(ctx, e, formId); // neither side read it
  await ctx.db.patch("evaluations", e._id, { steps: { ...e.steps, [formId]: "data" } });
  if (!process.env.SECRETARY_IMAGE) return;
  const waiting = { evaluationId: e._id, stage: e.stage!, formId };
  await ctx.scheduler.runAfter(0, internal.improve.testdata.forEvaluation, waiting);
  await ctx.scheduler.runAfter(DATA_MS, internal.improve.evaluations.noData, { ...waiting, reason: "test data: none after 15 minutes" });
}

async function formDone(ctx: MutationCtx, e: Evaluation, formId: Id<"forms">) {
  const { [formId]: _done, ...steps } = e.steps ?? {};
  await ctx.db.patch("evaluations", e._id, { steps });
  if (!Object.keys(steps).length) await decide(ctx, e._id);
}

/** Each side's reading of the form in this stage, if it has one. */
async function schemas(ctx: QueryCtx, e: Evaluation, formId: Id<"forms">) {
  const out = [];
  for (const r of await stageRuns(ctx, e)) {
    if (r.kind !== "survey" || r.formId !== formId) continue;
    const obs = await ctx.db.query("observations").withIndex("by_run", (q) => q.eq("runId", r._id)).first();
    if (obs) out.push({ side: r.side!, observationId: obs._id, schema: schemaKey(obs.questions as Question[]), questions: obs.questions as Question[] });
  }
  return out;
}

/** What a form needs test data for, while it waits for some: the distinct schemas the two sides read. */
export const needData = internalQuery({
  args: { evaluationId: v.id("evaluations"), formId: v.id("forms") },
  handler: async (ctx, { evaluationId, formId }) => {
    const e = (await ctx.db.get(evaluationId))!;
    return [...new Map((await schemas(ctx, e, formId)).map((s) => [s.schema, s.questions]))].map(([schema, questions]) => ({ schema, questions }));
  },
});

/** The form's test data is made: queue its fills. A schema left out could not be answered, so the side that wrote it fails. */
export const prepared = internalMutation({
  args: { evaluationId: v.id("evaluations"), stage: evaluationStage, formId: v.id("forms"),
    packets: v.array(v.object({ schema: v.string(), answers: v.any(), files: v.record(v.string(), v.id("_storage")) })) },
  handler: async (ctx, { evaluationId, stage, formId, packets }) => {
    const e = (await ctx.db.get(evaluationId))!;
    if (e.status !== "running" || e.stage !== stage || e.steps?.[formId] !== "data") return; // already done
    const made = new Map<string, Id<"testPackets">>();
    for (const p of packets) made.set(p.schema, await ctx.db.insert("testPackets", { ...p, formId, evaluationId }));
    const ready = (await schemas(ctx, e, formId)).filter((s) => made.has(s.schema));
    if (!ready.length) return formDone(ctx, e, formId);
    await ctx.db.patch("evaluations", evaluationId, { steps: { ...e.steps, [formId]: "fill" } });
    const { holdout } = (await ctx.db.get(formId))!;
    for (let repeat = 0; repeat < e.repeats; repeat++)
      for (const s of ready)
        await queueSide(ctx, e, holdout, { side: s.side, kind: "fill", formId, repeat, observationId: s.observationId, testPacketId: made.get(s.schema) });
  },
});

/** The sealed core failed: the evaluation is void, not scored, and goes to the owner. */
async function voidIt(ctx: MutationCtx, e: Evaluation, reason: string) {
  await ctx.db.patch("evaluations", e._id, { status: "void", endedAt: Date.now() });
  await report(ctx, "secretary", `Evaluation ${e._id} is void: the sealed core failed (${reason.slice(0, 500)}).`);
}

/** An evaluation's test data could not be made, or is still not there after DATA_MS. */
export const noData = internalMutation({
  args: { evaluationId: v.id("evaluations"), stage: evaluationStage, formId: v.id("forms"), reason: v.string() },
  handler: async (ctx, { evaluationId, stage, formId, reason }) => {
    const e = (await ctx.db.get(evaluationId))!;
    if (e.status === "running" && e.stage === stage && e.steps?.[formId] === "data") await voidIt(ctx, e, reason);
  },
});

// ---- The verdict. ----

const ZERO: FillScore = { pass: 0, matched: 0, outsideEdits: 0, brokenReaders: 0, unpreparedRequired: 0, unobservedControls: 0 };

/** Every fill of the stage scored. A fill that crashed, timed out or never ran (its side's survey failed) scores zero. */
async function score(ctx: QueryCtx, e: Evaluation) {
  const runs = await stageRuns(ctx, e);
  const scored = { current: { visible: [] as ScoredFill[], heldOut: [] as ScoredFill[] }, candidate: { visible: [] as ScoredFill[], heldOut: [] as ScoredFill[] } };
  for (const form of e.forms) {
    const part = (await ctx.db.get(form))!.holdout ? "heldOut" : "visible";
    for (let repeat = 0; repeat < e.repeats; repeat++)
      for (const side of SIDES) {
        const run = runs.find((r) => r.kind === "fill" && r.formId === form && r.side === side && r.repeat === repeat);
        scored[side][part].push({ ...pick(run?.status === "done" && run.result ? run.result : ZERO), form, repeat });
      }
  }
  return scored;
}

const summary = (x: ReturnType<typeof sideScore>) =>
  `${x.passAll}/${x.forms.length} forms passing every repeat, ${(x.matched.reduce((a, b) => a + b, 0) / Math.max(x.matched.length, 1) * 100).toFixed(0)}% matched`;

/** Post on the thread, and on the pull request; `kept` once it is decided. */
async function announce(ctx: MutationCtx, e: Evaluation, text: string, kept?: boolean) {
  await post(ctx, "core", text);
  if (e.pr && onGitHub()) await ctx.scheduler.runAfter(0, internal.improve.issues.verdict, { pr: e.pr, sha: e.candidate, text, kept });
}

/** Every form of the stage is done. A screen not worse goes on to the full stage; the full stage gets the keep rule. */
async function decide(ctx: MutationCtx, id: Id<"evaluations">) {
  const e = (await ctx.db.get(id))!;
  const s = await score(ctx, e);
  const end = async (scores: object, verdict: { kept: boolean; reasons: string[] }, text: string) => {
    await ctx.db.patch("evaluations", id, { status: "done", scores, verdict, endedAt: Date.now() });
    await announce(ctx, e, text, verdict.kept);
  };
  if (e.stage === "screen") {
    const r = screen(s.candidate.visible, s.current.visible);
    const scores = { screen: { candidate: sideScore(s.candidate.visible), current: sideScore(s.current.visible), result: r } };
    if (!r.pass)
      return end(scores, { kept: false, reasons: [`screen: ${r.reason}`] },
        `Evaluation ${id} (${e.candidate.slice(0, 10)}: ${e.note}): not kept at the screen, ${r.reason}. ` +
        `Candidate ${summary(scores.screen.candidate)}; current ${summary(scores.screen.current)}.`);
    const full = await examForms(ctx, e);
    await ctx.db.patch("evaluations", id, { stage: "full", forms: full.map((f) => f._id), scores });
    await announce(ctx, e, `Evaluation ${id} passed the screen (${r.reason}); the exam is on ${full.filter((f) => !f.holdout).length} visible and ${full.filter((f) => f.holdout).length} held-out form(s).`);
    return startStage(ctx, id);
  }
  const k = keep(s.candidate, s.current);
  const verdict = e.incidentId ? keepFix(s.candidate, s.current, (await ctx.db.get(e.incidentId))!.formId) : { kept: k.kept, reasons: k.reasons };
  if ((await currentVersion(ctx)) !== e.current) { verdict.kept = false; verdict.reasons.push("the current version changed while this ran; merge the base branch into yours and ask again"); }
  // A verdict on a fix is news for the incident: the next session starts now, with it in its brief, not after a rest.
  if (e.incidentId && !verdict.kept && (await ctx.db.get(e.incidentId))?.kind !== "fill") await ctx.db.patch("incidents", e.incidentId, { restUntil: undefined });
  const passRate = (fs: ScoredFill[]) => (fs.length ? fs.filter((f) => f.pass === 1).length / fs.length : 0);
  const scores = { ...(e.scores ?? {}),
    visible: { current: sideScore(s.current.visible), candidate: sideScore(s.candidate.visible), tests: k.visible.tests },
    heldOut: { current: passRate(s.current.heldOut), candidate: passRate(s.candidate.heldOut) } };
  await end(scores, verdict,
    `Evaluation ${id} (${e.candidate.slice(0, 10)}: ${e.note}${e.incidentId ? `; the fix rule, incident ${e.incidentId}` : ""}): ${verdict.kept ? "KEPT" : "not kept"}. ` +
    `Visible: ${summary(scores.visible.candidate)} vs ${summary(scores.visible.current)} (${k.visible.tests.map((t) => `${t.level}: p(better) ${t.better.toFixed(3)}`).join(", ")}). ` +
    `Held out: ${(scores.heldOut.candidate - scores.heldOut.current).toFixed(2)}.${verdict.reasons.length ? " " + verdict.reasons.join("; ") + "." : ""}`);
}
