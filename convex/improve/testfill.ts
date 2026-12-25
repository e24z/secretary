// The test fill: as soon as Secretary has read a form the applicant is applying on, it tries filling it in with an invented
// person's answers, and never submits. The applicant is not kept waiting: they answer the questions meanwhile. What goes wrong
// opens an incident (incidents.ts) before their own answers are ever at stake, and since nothing in the run is theirs, the
// researcher can look at all of it. Once for each reading of a form, and only while Secretary works on itself (shared/costs.ts).
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../shared/functions";
import { researchOn } from "../shared/costs";
import { isTestFill, queueRun, report } from "../shared/lib";
import { fillFailed, fillProblem, liveApplications } from "./incidents";

/** The test fill made from this reading of the form, if there has been one. */
export const testFillOf = async (ctx: QueryCtx, observationId: Id<"observations">) =>
  (await ctx.db.query("runs").withIndex("by_observation", (q) => q.eq("observationId", observationId)).collect()).find(isTestFill) ?? null;

/** Try this reading of the form, if the applicant is applying there and it has not been tried. */
export async function tryFilling(ctx: MutationCtx, observationId: Id<"observations">) {
  if (await wanted(ctx, observationId)) await ctx.scheduler.runAfter(0, internal.improve.testdata.forTestFill, { observationId });
}

async function wanted(ctx: QueryCtx, observationId: Id<"observations">) {
  const obs = (await ctx.db.get(observationId))!;
  return await researchOn(ctx) && (await liveApplications(ctx, obs.formId)).length > 0 && !await testFillOf(ctx, observationId) ? obs : null;
}

/** The questions to invent answers to; null if there is nothing left to try. */
export const needs = internalQuery({
  args: { observationId: v.id("observations") },
  handler: async (ctx, { observationId }) => {
    const obs = await wanted(ctx, observationId);
    return obs && { formId: obs.formId, questions: obs.questions };
  },
});

/** The answers are made: queue the fill, by the version that read the form. */
export const queue = internalMutation({
  args: { observationId: v.id("observations"), testPacketId: v.id("testPackets") },
  handler: async (ctx, { observationId, testPacketId }) => {
    const obs = await wanted(ctx, observationId);
    if (!obs) return;
    const { holdout } = (await ctx.db.get(obs.formId))!;
    await queueRun(ctx, { kind: "fill", version: obs.version, formId: obs.formId, observationId, testPacketId, holdout, why: "research" });
  },
});

/** No answers could be made, so the form goes untried until the applicant's own fill. */
export const noAnswers = internalMutation({
  args: { observationId: v.id("observations"), reason: v.string() },
  handler: async (ctx, { observationId, reason }) => {
    const obs = (await ctx.db.get(observationId))!, form = (await ctx.db.get(obs.formId))!;
    await report(ctx, "core", `No test fill of ${form.holdout ? "a held-out form" : `form ${form._id}`}: ${form.holdout ? "its test answers could not be made" : reason.slice(0, 300)}.`);
  },
});

/** A test fill ended. The researcher's side failing opens the form's fill incident; the core's goes to the owner. */
export async function testFilled(ctx: MutationCtx, run: Doc<"runs">) {
  if (run.coreError) return void await report(ctx, "core", `Test fill ${run._id} failed in the sealed core: ${run.coreError.split("\n")[0].slice(0, 300)}`);
  const problem = fillProblem(run);
  if (problem && (await liveApplications(ctx, run.formId)).length)
    await fillFailed(ctx, run, `${problem} It was a test fill with invented answers, so all of it can be looked at: run ${run._id}.${run.error ? ` ${run.error.split("\n")[0].slice(0, 300)}` : ""}`);
}
