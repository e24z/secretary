// The test a researcher's fix has to pass. Plain code decides, and a fix that passes is merged at once (issues.ts), which makes it the current version.
//
//   The form it is for         the fix reads it, and fills it right REPEATS times out of REPEATS.
//   OTHERS that work already   the fix reads each and fills it right, once. If it doesn't, it gets a second try, and then the current version has one:
//                              only if that one still gets it right did the fix break the form. If not, the site changed, and the form is left out.
//
// "Right" is the checker's word (`fillProblem`): all that was given is there, nothing else was touched, and nothing was missed. The answers are an
// invented person's, new for each reading, so a fix can't be made to fit them.
//
// A form may work by now, through another fix. Then the current version itself takes the test, on that form alone, and passing it closes the incident.
//
// The test is of the fix. What else reaches the base branch meanwhile doesn't matter, as long as GitHub can still merge the two.
// Nothing waits here: each run that ends calls `advance`, which starts what follows. A run the sealed core broke is done once more. If it breaks again,
// the form is left out, or, if it is the one the fix is for, the test is void.
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../shared/functions";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { fillProblem, fillWorks, listingClosed, stuck, TRIES_BEFORE_TELLING } from "./incidents";
import { moveBase } from "./lab";
import { onGitHub } from "../shared/repo";
import { held } from "../shared/quota";
import { currentVersion, post, queueRun, report } from "../shared/lib";

const REPEATS = 3, OTHERS = 3, SECOND_TRY = 2;
const LATELY = 1000; // runs looked through for forms that work
const DATA_MS = 15 * 60_000, DATA_TRIES = 4;
type Evaluation = Doc<"evaluations">;
type Side = NonNullable<Doc<"runs">["side"]>;

/** Test a pull request's head (the core checked it: shared/repo.ts), or, without one, the current version. */
export const requestEvaluation = internalMutation({
  args: { candidate: v.optional(v.string()), pr: v.optional(v.number()), note: v.string(), incidentId: v.id("incidents") },
  handler: async (ctx, { incidentId, candidate, ...asked }) => {
    const current = await currentVersion(ctx), inc = (await ctx.db.get(incidentId))!;
    if (candidate === current) throw new ConvexError("that is the current version");
    if (!candidate && inc.kind !== "fill") throw new ConvexError("a form that could not be read is read again by itself whenever the current version changes");
    if (inc.status === "closed") throw new ConvexError("the incident is closed");
    if (await beingTested(ctx, incidentId)) throw new ConvexError("a fix for this incident is being tested; wait for its verdict");
    const forms = [inc.formId, ...(candidate ? await working(ctx, inc.formId) : [])];
    const id = await ctx.db.insert("evaluations", { ...asked, candidate: candidate ?? current, current, incidentId, forms, status: "running" });
    const e = (await ctx.db.get(id))!;
    for (const formId of forms) await survey(ctx, e, formId, "candidate");
    await post(ctx, "core", `Test ${id} of ${e.candidate.slice(0, 10)} (${e.note}) started, on form ${inc.formId} and ${forms.length - 1} that work already.`);
    return id;
  },
});

export const beingTested = async (ctx: QueryCtx, incidentId: Id<"incidents">) =>
  (await ctx.db.query("evaluations").withIndex("by_incident", (q) => q.eq("incidentId", incidentId)).collect()).some((e) => e.status === "running");

/** Open forms whose last fill by what was, or became, the current version was right: two of the same application system, where a fix is likeliest
 * to break something, and then others, the latest first. */
export async function working(ctx: QueryCtx, target: Id<"forms">) {
  const last = new Map<Id<"forms">, boolean>();
  for (const r of await ctx.db.query("runs").order("desc").take(LATELY)) {
    if (r.kind !== "fill" || r.trial || r.coreError || (r.status !== "done" && r.status !== "failed") || last.has(r.formId)) continue;
    if (r.side === "candidate" && !(await ctx.db.get(r.evaluationId!))?.verdict?.kept) continue;
    last.set(r.formId, !fillProblem(r));
  }
  const forms = (await Promise.all([...last].flatMap(([id, right]) => right && id !== target ? [ctx.db.get(id)] : []))).flatMap((f) => f && !f.closed ? [f] : []);
  const { system } = (await ctx.db.get(target))!, own = forms.filter((f) => f.system === system), rest = forms.filter((f) => f.system !== system);
  return [...own.slice(0, 2), ...rest, ...own.slice(2)].slice(0, OTHERS).map((f) => f._id);
}

// ---- The steps. ----

const queueFor = (ctx: MutationCtx, e: Evaluation, side: Side, run: Pick<Doc<"runs">, "kind" | "formId" | "observationId" | "testPacketId" | "retry">) =>
  queueRun(ctx, { ...run, side, version: e[side], evaluationId: e._id, why: "research" });
const survey = (ctx: MutationCtx, e: Evaluation, formId: Id<"forms">, side: Side) => queueFor(ctx, e, side, { kind: "survey", formId });

const runsOf = async (ctx: QueryCtx, e: Evaluation, formId: Id<"forms">) =>
  (await ctx.db.query("runs").withIndex("by_evaluation", (q) => q.eq("evaluationId", e._id)).collect()).filter((r) => r.formId === formId);

/** A run of a test ended: start what follows from it. */
export async function advance(ctx: MutationCtx, runId: Id<"runs">) {
  const run = (await ctx.db.get(runId))!, e = (await ctx.db.get(run.evaluationId!))!;
  if (e.status !== "running") return;
  if (e.stage) return voidIt(ctx, e, "it was started by the test before this one"); // only while a copy is updated
  if (run.coreError) {
    if (run.retry) return giveUp(ctx, e, run.formId, run.coreError);
    const { kind, formId, observationId, testPacketId } = run;
    await queueFor(ctx, e, run.side!, { kind, formId, observationId, testPacketId, retry: true });
    return;
  }
  if (run.kind === "survey") {
    const read = await ctx.db.query("observations").withIndex("by_run", (q) => q.eq("runId", runId)).first();
    return read ? askData(ctx, run, 1) : tried(ctx, e, run, run.closed ? "it says the listing has closed" : "it could not read it");
  }
  const fills = (await runsOf(ctx, e, run.formId)).filter((r) => r.observationId === run.observationId && !r.coreError);
  if (fills.some((r) => r.status === "queued" || r.status === "running")) return;
  const right = fills.filter((r) => !fillProblem(r)).length;
  return tried(ctx, e, run, right === fills.length ? null : `it filled it right ${right} of ${fills.length} times`);
}

/** One version's try at a form is over: `wrong` says what went wrong, if anything did. */
async function tried(ctx: MutationCtx, e: Evaluation, { formId, side, closed }: Pick<Doc<"runs">, "formId" | "side" | "closed">, wrong: string | null) {
  const say = (ok: boolean, said: string) => settle(ctx, e, formId, { ok, said });
  if (formId === e.forms[0]) return say(!wrong, wrong ?? `it filled it right ${REPEATS} of ${REPEATS} times`);
  if (side === "candidate") {
    if (!wrong) return say(true, "it still works");
    const tries = (await runsOf(ctx, e, formId)).filter((r) => r.kind === "survey" && r.side === "candidate" && !r.coreError).length;
    await survey(ctx, e, formId, tries < SECOND_TRY ? "candidate" : "current");
    return;
  }
  if (!wrong) return say(false, "it worked before this change, and with it does not");
  if (closed) { await ctx.db.patch("forms", formId, { closed }); await listingClosed(ctx, formId, closed); }
  return say(true, "left out, as it no longer works without this change either");
}

/** The sealed core failed at a form twice. */
const giveUp = (ctx: MutationCtx, e: Evaluation, formId: Id<"forms">, why: string) => formId === e.forms[0] ? voidIt(ctx, e, why)
  : settle(ctx, e, formId, { ok: true, said: "left out, as Secretary's own machinery failed on it" });

async function voidIt(ctx: MutationCtx, e: Evaluation, why: string) {
  await ctx.db.patch("evaluations", e._id, { status: "void", endedAt: Date.now() });
  for (const r of await ctx.db.query("runs").withIndex("by_evaluation", (q) => q.eq("evaluationId", e._id)).collect())
    if (r.status === "queued") await ctx.db.patch("runs", r._id, { status: "failed", coreError: "its test was over before it started", endedAt: Date.now() });
  await report(ctx, "core", `Test ${e._id} is void, through no fault of the fix: ${why.split("\n")[0].slice(0, 300)}`);
  await announce(ctx, e, `Test ${e._id} could not be finished, through no fault of this change. It can be asked for again.`);
  await goOn(ctx, e, "a test of its last fix could not be finished");
}

// ---- Test data (testdata.ts). ----

/** The test has moved on from this reading: its fills are queued, another try has begun, or the form is settled. */
const over = async (ctx: QueryCtx, e: Evaluation, reading: Doc<"runs">) => e.status !== "running" || !!e.results?.[reading.formId]
  || (await runsOf(ctx, e, reading.formId)).some((r) => r._creationTime > reading._creationTime);

/** Have answers made for a form just read, and look later whether they came. A model at its limit is waited for. */
async function askData(ctx: MutationCtx, reading: Doc<"runs">, tries: number) {
  const e = (await ctx.db.get(reading.evaluationId!))!;
  if (!process.env.SECRETARY_IMAGE || await over(ctx, e, reading)) return;
  if (tries > DATA_TRIES) return giveUp(ctx, e, reading.formId, "no test data could be made");
  const waits = await held(ctx);
  if (!waits) await ctx.scheduler.runAfter(0, internal.improve.testdata.forEvaluation, { surveyId: reading._id });
  await ctx.scheduler.runAfter(DATA_MS, internal.improve.evaluations.dataLate, { surveyId: reading._id, tries: waits ? tries : tries + 1 });
}
export const dataLate = internalMutation({
  args: { surveyId: v.id("runs"), tries: v.number() },
  handler: async (ctx, { surveyId, tries }) => askData(ctx, (await ctx.db.get(surveyId))!, tries),
});

export const needData = internalQuery({
  args: { surveyId: v.id("runs") },
  handler: async (ctx, { surveyId }) => (await ctx.db.query("observations").withIndex("by_run", (q) => q.eq("runId", surveyId)).first())!.questions,
});

/** The answers are made: fill the form with them. Without any, what the version read could not be answered, so its try failed. */
export const prepared = internalMutation({
  args: { surveyId: v.id("runs"), packet: v.optional(v.object({ schema: v.string(), answers: v.any(), files: v.record(v.string(), v.id("_storage")) })) },
  handler: async (ctx, { surveyId, packet }) => {
    const reading = (await ctx.db.get(surveyId))!, e = (await ctx.db.get(reading.evaluationId!))!, { formId, side } = reading;
    if (await over(ctx, e, reading)) return;
    if (!packet) return tried(ctx, e, reading, "what it read of the form could not be answered");
    const testPacketId = await ctx.db.insert("testPackets", { ...packet, formId, evaluationId: e._id });
    const { _id: observationId } = (await ctx.db.query("observations").withIndex("by_run", (q) => q.eq("runId", surveyId)).first())!;
    for (let n = 0; n < (formId === e.forms[0] ? REPEATS : 1); n++) await queueFor(ctx, e, side!, { kind: "fill", formId, observationId, testPacketId });
  },
});

// ---- The verdict. ----

/** A form is done with. When all are, the fix is kept if none speaks against it. */
async function settle(ctx: MutationCtx, e: Evaluation, formId: Id<"forms">, result: { ok: boolean; said: string }) {
  const results: NonNullable<Evaluation["results"]> = { ...e.results, [formId]: result };
  await ctx.db.patch("evaluations", e._id, { results });
  if (!e.forms.every((f) => results[f])) return;
  const lines = e.forms.map((f, i) => `${i ? `Form ${f}, which worked` : `Form ${f}, which this is for`}: ${results[f].said}.`);
  const reasons = lines.filter((_, i) => !results[e.forms[i]].ok), kept = !reasons.length;
  await ctx.db.patch("evaluations", e._id, { status: "done", verdict: { kept, reasons }, endedAt: Date.now() });
  await announce(ctx, e, `Test ${e._id} of ${e.candidate.slice(0, 10)} ${kept ? "passed" : "did not pass"}.\n\n${lines.map((l) => `- ${l}`).join("\n")}`, kept);
  if (!kept) await goOn(ctx, e, "the last fix did not pass its test");
  else if (e.candidate === e.current) await fillWorks(ctx, e.forms[0], `it can be filled by now (${e.current.slice(0, 10)})`);
}

/** Post on the thread, and on the pull request, which is merged if the fix is `kept`. */
async function announce(ctx: MutationCtx, e: Evaluation, text: string, kept?: boolean) {
  await post(ctx, "core", text);
  if (e.pr && onGitHub()) await ctx.scheduler.runAfter(0, internal.improve.issues.verdict, { evaluationId: e._id, pr: e.pr, sha: e.candidate, text, kept });
}

/** It came to nothing. The next session starts now, with this in its brief; after several, the applicant is told, and the incident rests as usual. */
async function goOn(ctx: MutationCtx, e: Evaluation, why: string) {
  const inc = e.incidentId && await ctx.db.get(e.incidentId);
  if (!inc || inc.status === "closed") return;
  if ((inc.sessions ?? 0) >= TRIES_BEFORE_TELLING) await stuck(ctx, inc, `Its agents have tried ${inc.sessions} times, and ${why}.`);
  else await ctx.db.patch("incidents", inc._id, { restUntil: undefined });
}

/** The fix was merged, as this commit: it is the current version from now on, so the applicant can be told. A survey incident closes when its form is read. */
export const wentLive = internalMutation({
  args: { evaluationId: v.id("evaluations"), sha: v.string() },
  handler: async (ctx, { evaluationId, sha }) => {
    await moveBase(ctx, sha);
    const inc = (await ctx.db.get((await ctx.db.get(evaluationId))!.incidentId!))!;
    if (inc.kind === "fill") await fillWorks(ctx, inc.formId, `a fix passed its test and is live (${sha.slice(0, 10)})`);
  },
});

/** The fix passed, but GitHub would not merge it. */
export const notMerged = internalMutation({
  args: { evaluationId: v.id("evaluations"), reason: v.string() },
  handler: async (ctx, { evaluationId, reason }) => {
    const said = `it passed its test, but GitHub would not merge it: ${reason}`;
    await ctx.db.patch("evaluations", evaluationId, { verdict: { kept: false, reasons: [said] } });
    await post(ctx, "core", `Test ${evaluationId}: ${said}`);
    await goOn(ctx, (await ctx.db.get(evaluationId))!, "the last fix passed its test but could not be merged");
  },
});
