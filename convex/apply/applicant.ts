// What the applicant's agent may do with their data (tools.ts makes each a tool). None can be called from
// outside. A copy of Secretary is one person's, so there is one applicant, and all of its data is theirs.
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../shared/functions";
import type { Doc, Id } from "../_generated/dataModel";
import { currentVersion, queueRun, randomToken, surveyPending } from "../shared/lib";
import { readsGithub } from "./projects";
import { fillProblem, incidentOf } from "../improve/incidents";
import { formFor, normalizeUrl } from "../shared/forms";
import { packetErrors, unprepared } from "../shared/packet";
import { application } from "./application";
import { publicQuestion, type Packet, type Question } from "../shared/types";

const site = () => process.env.PUBLIC_URL ?? process.env.CONVEX_SITE_URL ?? ""; // PUBLIC_URL: our own domain, if one passes its pages on to Convex

const applicant = (ctx: QueryCtx) => ctx.db.query("applicant").unique();

async function saveApplicant(ctx: MutationCtx, changes: Partial<Pick<Doc<"applicant">, "profile" | "settings">>) {
  const known = await applicant(ctx);
  if (known) await ctx.db.patch("applicant", known._id, changes);
  else await ctx.db.insert("applicant", { profile: {}, ...changes });
}

async function tracked(ctx: QueryCtx, id: Id<"applications">) {
  const app = await ctx.db.get(id);
  if (!app) throw new ConvexError("no such application");
  return app;
}

type View = { id: Id<"applications">; url: string; stage: Doc<"applications">["state"]["kind"]; note?: string };
const view = (a: Doc<"applications">): View => ({ id: a._id, url: a.url, stage: a.state.kind });

export const listApplications = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("applications").collect()).map(view),
});

/** Track an application by the job listing's address, and observe its form. */
export const track = internalMutation({
  args: { url: v.string() },
  handler: async (ctx, { url }) => {
    const norm = normalizeUrl(url);
    const formId = await formFor(ctx, norm); // the applicant's form joins the pool too: practice on it uses test data
    const existing = await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", formId)).first();
    if (existing) return view(existing);
    const { id } = await application.create(ctx, { url: norm, formId }, { type: "TRACK" });
    const note = await observe(ctx, id);
    const out = view((await ctx.db.get(id))!);
    if (note === WAITING) out.note = note;
    if (out.stage === "answering") out.note = READ_ALREADY;
    return out;
  },
});

export const READ_ALREADY = "Secretary has already read this form: its questions are ready now (get_questions). No event will come for it.";
export const WAITING = "Secretary cannot read this form yet. It has gone to Secretary's researchers to fix; when it can be read, its stage becomes answering and subscribed agents are told. Trying again will not help before then.";

/**
 * Use the current version's observation of this form if there is one. If the form has an incident (the current
 * version could not read it), wait for it to be fixed rather than pay for another survey. Otherwise survey it, once.
 */
async function observe(ctx: MutationCtx, id: Id<"applications">) {
  const app = (await ctx.db.get(id))!;
  const version = await currentVersion(ctx);
  const obs = await ctx.db.query("observations").withIndex("by_form_version", (q) => q.eq("formId", app.formId).eq("version", version)).order("desc").first();
  const form = (await ctx.db.get(app.formId))!;
  if (obs && !form.closed) { // one found closed is read again: it may have reopened
    if (app.state.kind !== "answering") await application.send(ctx, id, { type: "FORM_KNOWN" });
    return ctx.db.patch("applications", id, { observationId: obs._id });
  }
  if (app.state.kind !== "observing") await application.send(ctx, id, { type: "LOOK_AGAIN" });
  if (await incidentOf(ctx, app.formId)) return WAITING;
  const already = await surveyPending(ctx, app.formId, version);
  if (!already) await queueRun(ctx, { kind: "survey", version, formId: app.formId, holdout: form.holdout, why: "asked" });
  return already ? "Already reading this form. It takes a few minutes." : undefined;
}

export const observeAgain = internalMutation({
  args: { id: v.id("applications") },
  handler: async (ctx, { id }) => { await tracked(ctx, id); return await observe(ctx, id); },
});

/** The form's questions, without readers or page internals. */
export const questions = internalQuery({
  args: { id: v.id("applications") },
  handler: async (ctx, { id }) => {
    const app = await tracked(ctx, id);
    if (!app.observationId) return { stage: app.state.kind, questions: null };
    const obs = (await ctx.db.get(app.observationId))!;
    return { stage: app.state.kind, questions: (obs.questions as Question[]).map(publicQuestion), answers: app.answers ?? null };
  },
});

export const profile = internalQuery({
  args: {},
  handler: async (ctx) => (await applicant(ctx))?.profile ?? {},
});

/** How the applicant wants Secretary to work (convex/schema.ts, applicant.settings). */
export const settings = internalQuery({
  args: {},
  handler: async (ctx) => ({ tailor: (await applicant(ctx))?.settings?.tailor ?? null, github: readsGithub() }),
});

export const saveSettings = internalMutation({
  args: { tailor: v.optional(v.boolean()) },
  handler: async (ctx, { tailor }) => { if (tailor !== undefined) await saveApplicant(ctx, { settings: { ...(await applicant(ctx))?.settings, tailor } }); },
});

/** Merge facts into the profile; an empty value removes a fact. */
export const saveProfile = internalMutation({
  args: { facts: v.record(v.string(), v.string()) },
  handler: async (ctx, { facts }) => {
    const profile = { ...(await applicant(ctx))?.profile, ...facts };
    for (const [k, val] of Object.entries(profile)) if (val === "") delete profile[k];
    await saveApplicant(ctx, { profile });
    return profile;
  },
});

/** A link the applicant opens on their own device to upload a document. */
export const documentLink = internalMutation({
  args: { name: v.string() },
  handler: async (ctx, { name }) => {
    const uploadToken = randomToken();
    const id = await ctx.db.insert("documents", { name, uploadToken });
    return { documentId: id, link: `${site()}/upload?t=${uploadToken}` };
  },
});

/** A file Secretary made (documents.ts) becomes the applicant's document. */
export const keepDocument = internalMutation({
  args: { name: v.string(), storageId: v.id("_storage"), source: v.optional(v.string()), style: v.optional(v.string()), applicationId: v.optional(v.id("applications")) },
  handler: async (ctx, doc) => {
    if (doc.applicationId) await tracked(ctx, doc.applicationId);
    const file = (await ctx.db.system.get(doc.storageId))!;
    return ctx.db.insert("documents", { ...doc, sha256: hex(file.sha256) });
  },
});

/** Storage gives a file's hash in base64, or in hex in tests; documents keep it in hex. */
const hex = (hash: string) => /^[0-9a-f]{64}$/u.test(hash) ? hash : [...atob(hash)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** A document Secretary made: its Markdown source and style, to revise it. */
export const documentSource = internalQuery({
  args: { id: v.id("documents") },
  handler: async (ctx, { id }) => {
    const d = await ctx.db.get(id);
    if (!d) throw new ConvexError("no such document");
    if (!d.source) throw new ConvexError("this document was uploaded, not made by Secretary, so it has no source");
    return { name: d.name, style: d.style, source: d.source, application: d.applicationId ?? null };
  },
});

export const documents = internalQuery({
  args: {},
  handler: async (ctx) => {
    const docs = await ctx.db.query("documents").collect();
    return Promise.all(docs.map(async (d) => ({ id: d._id, name: d.name, uploaded: !!d.storageId, made: !!d.source,
      ...(d.applicationId ? { application: d.applicationId } : {}), ...(d.storageId ? { url: await ctx.storage.getUrl(d.storageId) } : {}) })));
  },
});

/**
 * Save answers bound to question keys, plus documents for file questions. They merge with the answers already saved
 * (an empty string removes one), so the packet fills up as the applicant answers. Refuses, naming each bad question.
 * The application is ready to fill only when every required question that would be shown is answered; until then it
 * stays answering, and `missing` names what is left.
 */
export const savePacket = internalMutation({
  args: { id: v.id("applications"), answers: v.record(v.string(), v.union(v.string(), v.array(v.string()))),
    documents: v.optional(v.record(v.string(), v.id("documents"))) },
  handler: async (ctx, { id, answers: given, documents: givenDocs = {} }) => {
    const app = await tracked(ctx, id);
    if (!app.observationId) throw new ConvexError("the form has not been observed yet");
    const stage = app.state.kind;
    if (stage !== "answering" && stage !== "ready") throw new ConvexError(`cannot change answers at stage ${stage}`);
    const answers = { ...(app.answers ?? {}), ...given };
    for (const [k, val] of Object.entries(answers)) if (val === "") delete answers[k];
    const documents = { ...((app.docs ?? {}) as Record<string, Id<"documents">>), ...givenDocs };
    const packet: Packet = { ...answers };
    const errors: string[] = [];
    for (const [key, docId] of Object.entries(documents)) {
      const doc = await ctx.db.get(docId);
      if (!doc) errors.push(`"${key}": no such document`);
      else if (!doc.storageId || !doc.sha256) errors.push(`"${key}": document "${doc.name}" has not been uploaded yet`);
      else packet[key] = { file: doc.name, sha256: doc.sha256 };
    }
    const questions = (await ctx.db.get(app.observationId))!.questions as Question[];
    errors.push(...packetErrors(questions, packet));
    if (errors.length) throw new ConvexError({ message: "packet refused", errors });
    const missing = missingOf(questions, packet);
    await ctx.db.patch("applications", id, { answers, docs: documents });
    if (missing.length && stage === "ready") await application.send(ctx, id, { type: "ANSWERS_MISSING" });
    if (!missing.length && stage === "answering") await application.send(ctx, id, { type: "ANSWERS_COMPLETE" });
    // Unless the applicant chose to use their own CV as it is, Secretary writes one for each role: say so when a form gets theirs.
    const notes: string[] = [];
    if ((await applicant(ctx))?.settings?.tailor !== false) for (const [key, docId] of Object.entries(givenDocs)) {
      const q = questions.find((x) => x.key === key), doc = await ctx.db.get(docId);
      if (!q || !/\b(cv|résumé|resume|curriculum)/iu.test(q.label) || !doc || (doc.source && doc.applicationId === id)) continue;
      const made = (await ctx.db.query("documents").collect())
        .filter((d) => d.applicationId === id && d.source).at(-1);
      const holds = doc.source ? "a CV made for another application" : "the applicant's own CV";
      notes.push(made
        ? `"${key}" (${q.label}) holds ${holds}, but "${made.name}" (${made._id}) was made for this application: unless they asked for theirs, save that one here once they approve it. Don't make another.`
        : `"${key}" (${q.label}) holds ${holds}. Unless they asked for that, make this role's CV (make_document with this application), show it to them, and save it here once they approve.`);
    }
    return { ...view((await ctx.db.get(id))!), missing, ...(notes.length ? { notes } : {}) };
  },
});

/** Required questions not yet answered, each with its label, for the agent to ask. */
function missingOf(questions: Question[], packet: Packet) {
  const byKey = new Map(questions.map((q) => [q.key, q]));
  return unprepared(questions, packet).map((key) => ({ key, label: byKey.get(key)!.label }));
}

/** Fill the form. Only a complete packet: a browser is never opened for a form with required questions unanswered. */
export const startFill = internalMutation({
  args: { id: v.id("applications") },
  handler: async (ctx, { id }) => {
    const app = await tracked(ctx, id);
    const stage = app.state.kind;
    if (stage !== "ready") throw new ConvexError(`cannot fill at stage ${stage}` + (stage === "answering" ? ": required questions are unanswered (save_packet lists them)" : ""));
    // Also checked here, as the last word before a browser opens.
    const packet: Packet = { ...(app.answers ?? {}) };
    for (const [key, docId] of Object.entries((app.docs ?? {}) as Record<string, Id<"documents">>)) {
      const doc = await ctx.db.get(docId);
      if (doc?.sha256) packet[key] = { file: doc.name, sha256: doc.sha256 };
    }
    const missing = missingOf((await ctx.db.get(app.observationId!))!.questions as Question[], packet);
    if (missing.length) throw new ConvexError({ message: "required questions are unanswered", missing });
    const form = (await ctx.db.get(app.formId))!;
    const runId = await queueRun(ctx, { kind: "fill", version: await currentVersion(ctx), formId: app.formId, observationId: app.observationId,
      applicationId: id, holdout: form.holdout, why: "asked" });
    await application.send(ctx, id, { type: "FILL" });
    await ctx.db.patch("applications", id, { runId });
    return view((await ctx.db.get(id))!);
  },
});

/** The review page: the live view of the filled form, where the applicant submits. */
export const reviewLink = internalQuery({
  args: { id: v.id("applications") },
  handler: async (ctx, { id }) => {
    const app = await tracked(ctx, id);
    if (app.state.kind !== "review") return { stage: app.state.kind, link: null };
    const run = app.runId ? await ctx.db.get(app.runId) : null;
    const result = run?.result;
    return { stage: app.state.kind, link: `${site()}/review?t=${app.state.token}`, unfilled: run?.handover?.unfilled ?? [], until: app.state.until,
      checker: result ? { complete: !fillProblem({ result }), matched: result.matched, outsideEdits: result.outsideEdits,
        brokenReaders: result.brokenReaders, unpreparedRequired: result.unpreparedRequired, unobservedControls: result.unobservedControls } : { complete: false } };
  },
});

export const markApplied = internalMutation({
  args: { id: v.id("applications"), applied: v.optional(v.boolean()) }, // false: it was marked by mistake
  handler: async (ctx, { id, applied = true }) => {
    const app = await tracked(ctx, id);
    if ((app.state.kind === "applied") !== applied) await application.send(ctx, id, { type: applied ? "SUBMITTED" : "NOT_SUBMITTED" });
  },
});
