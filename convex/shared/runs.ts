// Runs: queued, started in a box each (boxes.ts), executed by the sealed runner (src/runner.ts),
// which runs the researcher's code for the survey or fill. Kept forever: nothing deletes a run or its files.
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, mutation, query, type QueryCtx } from "./functions";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isTestFill, launchSoon, post, queueRun, report, runAuth } from "./lib";
import { fillFailed, fillProblem, listingClosed, resolve, surveyFailed } from "../improve/incidents";
import { advance } from "../improve/evaluations";
import { testFilled, tryFilling } from "../improve/testfill";
import { application } from "../apply/application";
import { ofRun, researchLeft } from "./costs";
import { lapsed } from "./codex";
import { limitArg } from "./limit";
import { held, lookFirst, pause, testsNow } from "./quota";
import { publish } from "../apply/events";
import type { Packet } from "./types";

const byStatus = (ctx: QueryCtx, status: Doc<"runs">["status"]) => ctx.db.query("runs").withIndex("by_status", (q) => q.eq("status", status));

/** Claim queued runs, what applicants asked for first and then the oldest, while fewer than RUN_CONCURRENCY are running, and start each one's box. Trials, evaluations
 * and test fills wait while the day's research limit is spent, or the model's account has none to spare (quota.ts); whatever an applicant may be waiting for does not,
 * unless it has shown that it needs the model, and the account is at its limit. */
export const launch = internalMutation({
  args: {},
  handler: async (ctx) => {
    if (!process.env.SECRETARY_IMAGE || await lapsed(ctx)) return; // no box starts without a way to the model
    const room = Number(process.env.RUN_CONCURRENCY ?? 8) - (await byStatus(ctx, "running").collect()).length;
    const queued = await byStatus(ctx, "queued").collect(), testing = (r: Doc<"runs">) => !!r.trial || !!r.evaluationId || isTestFill(r);
    const tests = !queued.some(testing) ? "all" : await researchLeft(ctx) <= 0 || await lookFirst(ctx) ? "none" : await testsNow(ctx);
    const wait = await held(ctx);
    const may = (r: Doc<"runs">) => r.waits && wait ? false : !testing(r) || tests === "all" || (tests === "trials" && !!r.trial);
    for (const r of queued.filter(may).sort((a, b) => Number(testing(a)) - Number(testing(b))).slice(0, Math.max(0, room))) {
      await ctx.db.patch("runs", r._id, { status: "running", claimedAt: Date.now(), waits: undefined });
      await ctx.scheduler.runAfter(0, internal.shared.boxes.run, { id: r._id, secret: r.secret, version: r.version, applicant: !!r.applicationId });
    }
  },
});

const STALE_MS = 45 * 60_000; // the runner's own limit is 30 minutes (src/runner.ts)

/**
 * A run claimed long ago with no result: its sandbox died. A trial, a test fill or a survey goes back to the queue; an applicant's
 * fill fails and becomes an incident; an evaluation's run is failed by the core, which voids the evaluation.
 */
export const expire = internalMutation({
  args: {},
  handler: async (ctx) => {
    const coreError = "interrupted: no result long past the time limit";
    let requeued = 0, failed = 0;
    for (const r of await byStatus(ctx, "running").collect()) {
      if ((r.claimedAt ?? r._creationTime) > Date.now() - STALE_MS) continue;
      await ofRun(ctx, r, r.claimedAt ?? r._creationTime);
      const app = r.applicationId ? await ctx.db.get(r.applicationId) : null;
      if (!r.evaluationId && !(r.kind === "fill" && app)) {
        await ctx.db.patch("runs", r._id, { status: "queued", claimedAt: undefined, liveUrl: undefined });
        requeued++;
        continue;
      }
      await ctx.db.patch("runs", r._id, { status: "failed", coreError, endedAt: Date.now() });
      failed++;
      if (r.evaluationId) await advance(ctx, r._id);
      else if (app?.runId === r._id && app.state.kind === "filling") {
        await application.send(ctx, app._id, { type: "FILL_FAILED" });
        await publish(ctx, "fillFailed", app._id);
        await fillFailed(ctx, { ...r, coreError }, fillProblem({ coreError })!);
      }
    }
    await launchSoon(ctx);
    if (requeued + failed) await post(ctx, "core", `Stale runs: ${requeued} queued again, ${failed} failed by the core.`);
  },
});

/** Everything the runner needs to do one run: the version to run, the form, and for a fill its observation and packet. */
export const spec = query({
  args: { id: v.id("runs"), secret: v.string() },
  handler: async (ctx, { id, secret }) => {
    const run = await runAuth(ctx, id, secret);
    const form = (await ctx.db.get(run.formId))!;
    const obs = run.observationId ? await ctx.db.get(run.observationId) : null;
    let packet: Packet | undefined;
    const files: Record<string, { name: string; url: string }> = {};
    if (run.applicationId) {
      const app = (await ctx.db.get(run.applicationId))!;
      const p: Packet = (packet = { ...app.answers });
      for (const [key, docId] of Object.entries(app.docs ?? {})) {
        const doc = (await ctx.db.get(docId))!;
        p[key] = { file: doc.name, sha256: doc.sha256! };
        files[key] = { name: doc.name, url: (await ctx.storage.getUrl(doc.storageId!))! };
      }
    } else if (run.testPacketId) {
      const tp = (await ctx.db.get(run.testPacketId))!;
      packet = tp.answers;
      for (const [key, sid] of Object.entries(tp.files)) files[key] = { name: (tp.answers[key] as { file: string }).file, url: (await ctx.storage.getUrl(sid))! };
    }
    return { kind: run.kind, version: run.version,
      url: form.url, questions: obs?.questions, packet, files, review: !!run.applicationId };
  },
});

/** What an applicant's fill may reach (boxes.ts): its form, and the requests the form's own survey made. */
export const reach = query({
  args: { id: v.id("runs"), secret: v.string() },
  handler: async (ctx, { id, secret }) => {
    const run = await runAuth(ctx, id, secret);
    const obs = run.observationId ? await ctx.db.get(run.observationId) : null;
    const survey = obs && (await ctx.db.get(obs.runId));
    const net = survey?.files.find((f) => f.name === "network.json");
    return { url: (await ctx.db.get(run.formId))!.url, requests: net ? await ctx.storage.getUrl(net.storageId) : null };
  },
});

export const uploadUrl = mutation({
  args: { id: v.id("runs"), secret: v.string() },
  handler: async (ctx, { id, secret }) => { await runAuth(ctx, id, secret); return ctx.storage.generateUploadUrl(); },
});

export const setLive = mutation({
  args: { id: v.id("runs"), secret: v.string(), liveUrl: v.string() },
  handler: async (ctx, { id, secret, liveUrl }) => { await runAuth(ctx, id, secret); await ctx.db.patch("runs", id, { liveUrl }); },
});

/** Files are appended as they are made; nothing ever removes one. */
export const addFile = mutation({
  args: { id: v.id("runs"), secret: v.string(), name: v.string(), storageId: v.id("_storage") },
  handler: async (ctx, { id, secret, name, storageId }) => {
    const run = await runAuth(ctx, id, secret);
    await ctx.db.patch("runs", id, { files: [...run.files, { name, storageId }] });
  },
});

/**
 * The run ended. `error`: the researcher's side failed (a failed survey or fill). `coreError`: the sealed core failed.
 * A survey may report the posting closed; a visible form is then marked closed (held-out ones only by an evaluation).
 * The current version's own surveys serve applicants: one that reads the form moves those waiting on to answering and
 * closes the form's incident; one that finds the listing closed tells them; one the core itself broke is tried once
 * more; one that needed the model while its account was at a limit (`limit`) waits for that to be over, and is no failure of anyone's; any other failure opens or keeps the form's incident (convex/improve/incidents.ts). A form just read is tried at
 * once with invented answers, if the applicant is applying there (convex/improve/testfill.ts).
 */
export const finish = mutation({
  args: { id: v.id("runs"), secret: v.string(), error: v.optional(v.string()), coreError: v.optional(v.string()), limit: v.optional(limitArg),
    result: v.optional(v.any()), handover: v.optional(v.any()), closed: v.optional(v.string()),
    observation: v.optional(v.object({ questions: v.any() })),
    spent: v.optional(v.array(v.object({ model: v.string(), input: v.number(), cached: v.number(), output: v.number(), usd: v.number() }))) }, // what its code's model calls cost, by model
  handler: async (ctx, { id, secret, error, coreError, limit, result, handover, closed, observation, spent }) => {
    const run = await runAuth(ctx, id, secret);
    if (run.status !== "running") throw new ConvexError(`run is ${run.status}`);
    if (limit) await pause(ctx, limit);
    // An applicant's fill is for when they are there to review it, and a trial for the researcher who is watching. Anything else can wait.
    if (limit && !run.trial && !(run.kind === "fill" && run.applicationId)) {
      await ctx.db.patch("runs", id, { status: "queued", waits: true, claimedAt: undefined, liveUrl: undefined });
      await ofRun(ctx, run, run.claimedAt!, spent);
      await launchSoon(ctx);
      if (run.kind === "survey" && !run.evaluationId) for (const app of (await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", run.formId)).collect()).filter((a) => a.state.kind === "observing"))
        await publish(ctx, "waits", app._id);
      return;
    }
    // A private fill can contain applicant data even in its claimed listing-closure text. Confirm
    // closure independently on the public page; keep the original handover private.
    if (closed && run.kind === "fill" && run.applicationId) error ??= "The fill reported the listing closed before review.";
    await ctx.db.patch("runs", id, { status: error || coreError ? "failed" : "done", waits: limit && true, error, coreError, result, handover, closed: run.kind === "survey" ? closed : undefined, endedAt: Date.now() });
    await ofRun(ctx, run, run.claimedAt!, spent);
    await launchSoon(ctx); // there is room for another
    if (closed && run.kind === "survey" && !run.holdout && !error && !coreError) await ctx.db.patch("forms", run.formId, { closed });
    const serves = run.kind === "survey" && !run.evaluationId && !run.trial; // only the current version's own surveys serve applicants
    const waiting = async () => (await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", run.formId)).collect()).filter((a) => a.state.kind === "observing");
    if (run.kind === "survey" && observation && !error && !coreError) {
      const obsId = await ctx.db.insert("observations", { formId: run.formId, version: run.version, runId: id, ...observation });
      if (serves) {
        await ctx.db.patch("forms", run.formId, { closed: undefined });
        for (const app of await waiting()) {
          await application.send(ctx, app._id, { type: "FORM_READ" });
          await ctx.db.patch("applications", app._id, { observationId: obsId });
          await publish(ctx, "formRead", app._id);
        }
        await resolve(ctx, run.formId, `read by version ${run.version.slice(0, 10)}`);
        await tryFilling(ctx, obsId);
      }
    } else if (serves && closed && !error && !coreError) {
      await listingClosed(ctx, run.formId, closed);
    } else if (serves && coreError && !run.retry) {
      await queueRun(ctx, { kind: "survey", version: run.version, formId: run.formId, holdout: run.holdout, retry: true, why: run.why });
    } else if (serves) {
      if (coreError) await report(ctx, "core", `An applicant's survey ${id} failed in the sealed core twice: ${coreError.split("\n")[0].slice(0, 300)}`);
      await surveyFailed(ctx, run, error ?? "Secretary's own machinery failed reading it; reported to the owner.");
    }
    if (run.evaluationId) await advance(ctx, id);
    if (isTestFill(run)) await testFilled(ctx, { ...run, error: error ?? (closed && "The fill reported the listing closed."), coreError, result });
    if (run.kind === "fill" && run.applicationId) {
      const app = await ctx.db.get(run.applicationId);
      if (app?.runId !== id || app.state.kind !== "filling") return;
      const problem = fillProblem({ error, coreError, result });
      if (problem && !limit) await fillFailed(ctx, { ...run, error, coreError, result }, problem);
      await application.send(ctx, run.applicationId, { type: error || coreError ? "FILL_FAILED" : "FILLED" });
      await publish(ctx, limit ? "waits" : error || coreError ? "fillFailed" : "review", run.applicationId);
    }
  },
});

/** The runner keeps the review browser while this is true. */
export const reviewOpen = query({
  args: { id: v.id("runs"), secret: v.string() },
  handler: async (ctx, { id, secret }) => {
    const run = await runAuth(ctx, id, secret);
    const app = run.applicationId ? await ctx.db.get(run.applicationId) : null;
    return app?.state.kind === "review" && app.runId === id && app.state.until > Date.now();
  },
});

/** Absolute review deadline, updated whenever the applicant extends or closes the review. */
export const reviewDeadline = query({
  args: { id: v.id("runs"), secret: v.string() },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, { id, secret }) => {
    const run = await runAuth(ctx, id, secret);
    const app = run.applicationId ? await ctx.db.get(run.applicationId) : null;
    return app?.state.kind === "review" && app.runId === id ? app.state.until : null;
  },
});

/** The review browser closed: the application can be filled again when the applicant asks. Not news: the review page
 * says it closed, and a message for each closed review only invites the agent to fill again unasked. */
export const reviewClosed = mutation({
  args: { id: v.id("runs"), secret: v.string() },
  handler: async (ctx, { id, secret }) => {
    const run = await runAuth(ctx, id, secret);
    const app = run.applicationId ? await ctx.db.get(run.applicationId) : null;
    if (run.endedAt) await ofRun(ctx, run, run.endedAt); // the box stayed open for the review
    if (app?.state.kind === "review" && app.runId === id) await application.send(ctx, app._id, { type: "REVIEW_CLOSED" });
  },
});

// Used by the HTTP pages (convex/http.ts).
export const byReviewToken = internalQuery({
  args: { t: v.string() },
  handler: async (ctx, { t }) => {
    const app = await ctx.db.query("applications").withIndex("by_review", (q) => q.eq("state.token", t)).first();
    const run = app?.runId ? await ctx.db.get(app.runId) : null;
    if (!app || !run) return null;
    // The files the fill uploaded, so the applicant can see which version went in: answers can't change once filling.
    const obs = app.observationId ? await ctx.db.get(app.observationId) : null;
    const label = (key: string) => (obs?.questions as { key: string; label: string }[] | undefined)?.find((q) => q.key === key)?.label ?? key;
    const files = [];
    for (const [key, docId] of Object.entries((app.docs ?? {}) as Record<string, Id<"documents">>)) {
      const doc = await ctx.db.get(docId);
      if (doc?.storageId && doc.sha256) files.push({ question: label(key), name: doc.name, sha256: doc.sha256, made: !!doc.source, url: await ctx.storage.getUrl(doc.storageId) });
    }
    return { url: app.url, liveUrl: run.liveUrl ?? null, files, checkerComplete: !fillProblem(run) };
  },
});

/** An open review page pings; the browser stays two minutes past the last ping, and at least REVIEW_MS after the fill. */
export const ping = internalMutation({
  args: { t: v.string() },
  handler: async (ctx, { t }) => {
    const app = await ctx.db.query("applications").withIndex("by_review", (q) => q.eq("state.token", t)).first();
    const until = Date.now() + 2 * 60_000;
    if (app?.state.kind === "review" && until > app.state.until) await application.send(ctx, app._id, { type: "KEEP_OPEN", until });
  },
});

export const attachDocument = internalMutation({
  args: { t: v.string(), storageId: v.id("_storage"), sha256: v.string() },
  handler: async (ctx, { t, storageId, sha256 }) => {
    const doc = await ctx.db.query("documents").withIndex("by_upload", (q) => q.eq("uploadToken", t)).unique();
    if (!doc || doc.storageId) return false; // one upload per link
    await ctx.db.patch("documents", doc._id, { storageId, sha256 });
    return true;
  },
});

export type RunId = Id<"runs">;
