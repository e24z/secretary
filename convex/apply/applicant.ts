// What the applicant's agent may do with their data (tools.ts makes each a tool). None can be called from
// outside. A copy of Secretary is one person's, so there is one applicant, and all of its data is theirs.
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../shared/functions";
import type { Doc, Id } from "../_generated/dataModel";
import { lapsed } from "../shared/codex";
import { held } from "../shared/quota";
import { currentVersion, queueRun, randomToken, surveyPending } from "../shared/lib";
import { readsGithub } from "./projects";
import { fillProblem, incidentOf } from "../improve/incidents";
import { testFillOf, tryFilling } from "../improve/testfill";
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

type View = { id: Id<"applications">; url: string; stage: Doc<"applications">["state"]["kind"]; note?: string; next?: string };
const view = (a: Doc<"applications">): View => ({ id: a._id, url: a.url, stage: a.state.kind });

/** Every application, those waiting on the applicant first: what each waits for, and how the test fill of its form went. */
export const listApplications = internalQuery({
  args: {},
  handler: async (ctx) => {
    const all = await Promise.all((await ctx.db.query("applications").collect()).map(async (a) => ({ ...view(a), ...await standing(ctx, a) })));
    const order = ["applicant", "secretary", "no one"];
    return all.sort((a, b) => order.indexOf(a.waitingFor) - order.indexOf(b.waitingFor));
  },
});

async function standing(ctx: QueryCtx, a: Doc<"applications">): Promise<{ waitingFor: "applicant" | "secretary" | "no one"; next: string; missing?: { key: string; label: string }[]; testFill?: string }> {
  const stage = a.state.kind;
  if (stage === "applied") return { waitingFor: "no one", next: "submitted" };
  if (stage === "closed") return { waitingFor: "no one", next: "the listing has closed" };
  const wait = await held(ctx), ended = await lapsed(ctx), waits = (r?: Doc<"runs"> | null) => !!wait && !!r?.waits;
  if (stage === "observing" && wait && (await ctx.db.query("runs").withIndex("by_status", (q) => q.eq("status", "queued")).collect()).some((r) => r.formId === a.formId && (waits(r) || ended)))
    return { waitingFor: "secretary", next: `it reads the form as soon as it can: ${wait}` };
  if (stage === "observing") return { waitingFor: "secretary", next: await incidentOf(ctx, a.formId) ? "it could not read the form, which has gone to be fixed (list_repairs)" : "it is reading the form" };
  if (stage === "filling") return { waitingFor: "secretary", next: "it is filling the form" };
  if (stage === "review") return { waitingFor: "applicant", next: "check the filled form and submit it (get_review_link); it closes soon" };
  const testFill = await tested(ctx, a);
  if (stage === "ready" && a.runId && waits(await ctx.db.get(a.runId))) return { waitingFor: "secretary", testFill, next: `every answer is there, but filling this form has to wait: ${wait}` };
  if (stage === "ready") return { waitingFor: testFill === FAILED ? "secretary" : "applicant", testFill, next: testFill === FAILED ? "every answer is there, but filling this form is being fixed" : "say they can review now, and Secretary fills it (start_fill)" };
  const questions = (await ctx.db.get(a.observationId!))!.questions as Question[];
  const packet = await packetOf(ctx, a), missing = missingOf(questions, packet), cv = questions.find(isCv);
  const next = [`${questions.filter((q) => q.key in packet).length} of ${questions.length} questions answered, ${missing.length} that must be are not`];
  if (cv) {
    const made = await cvMadeFor(ctx, a._id);
    next.push(cv.key in packet ? "a CV is saved" : made ? `"${made.name}" is made, and not saved here yet: save it once they approve it` : "no CV yet");
  }
  if (!questions.some((q) => q.required)) next.push("the form was read as requiring nothing, which is rarely right: go through all of get_questions with them");
  return { waitingFor: "applicant", next: next.join("; "), missing, testFill };
}

const isCv = (q: Question) => q.kind === "file" && /\b(cv|résumé|resume|curriculum)/iu.test(q.label);
/** The latest CV or letter Secretary made for this application. */
const cvMadeFor = async (ctx: QueryCtx, id: Id<"applications">) => (await ctx.db.query("documents").collect()).filter((d) => d.applicationId === id && d.source).at(-1);

const FAILED = "failed: Secretary cannot fill this form correctly yet, and it has gone to be fixed (list_repairs)";
/** Whether Secretary can fill this form, as far as its own try or a fill since has shown. */
async function tested(ctx: QueryCtx, a: Doc<"applications">) {
  if (await incidentOf(ctx, a.formId, "fill")) return FAILED;
  const run = a.observationId ? await testFillOf(ctx, a.observationId) : null;
  if (!run) return "not tried";
  if (run.status === "queued" || run.status === "running") return "being tried now with invented answers";
  return fillProblem(run) ? "not known" : "worked";
}

/** The saved answers and documents, as a fill is given them. A document not uploaded yet is left out. */
async function packetOf(ctx: QueryCtx, app: Doc<"applications">) {
  const packet: Packet = { ...(app.answers ?? {}) };
  for (const [key, docId] of Object.entries((app.docs ?? {}) as Record<string, Id<"documents">>)) {
    const doc = await ctx.db.get(docId);
    if (doc?.sha256) packet[key] = { file: doc.name, sha256: doc.sha256 };
  }
  return packet;
}

/** Track an application by the job listing's address, and observe its form. */
export const track = internalMutation({
  args: { url: v.string() },
  handler: async (ctx, { url }) => {
    const norm = normalizeUrl(url);
    const formId = await formFor(ctx, norm); // the applicant's form joins the pool too: tests on it use invented answers
    const existing = await ctx.db.query("applications").withIndex("by_form", (q) => q.eq("formId", formId)).first();
    if (existing) return { ...view(existing), next: KEEP_LOOKING };
    const { id } = await application.create(ctx, { url: norm, formId }, { type: "TRACK" });
    const note = await observe(ctx, id);
    const out = view((await ctx.db.get(id))!);
    if (note === WAITING) out.note = note;
    if (out.stage === "answering") out.note = READ_ALREADY;
    return { ...out, next: KEEP_LOOKING };
  },
});

/** Said with every job tracked, since an agent may never be shown the server's instructions (mcp.ts). */
const KEEP_LOOKING = "Unless you are subscribed to application.updated, set up a recurring check of list_applications now, yourself: every few minutes until this form is read, then about every 15 minutes "
  + "while any application is open. When one is waiting for the applicant, go to them: say which job is ready, what it needs from them, and offer to write a CV for it, unless they use their own as it is. "
  + "Tell them too when something breaks or is fixed. Never ask them to set this up or to check for themselves.";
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
    await ctx.db.patch("applications", id, { observationId: obs._id });
    return tryFilling(ctx, obs._id); // if it was read when no one was applying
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
  handler: async (ctx) => ({ tailor: (await applicant(ctx))?.settings?.tailor ?? null, agents: (await applicant(ctx))?.settings?.agents ?? null, keep: (await applicant(ctx))?.settings?.keep ?? null, keepWeek: (await applicant(ctx))?.settings?.keepWeek ?? null, github: readsGithub() }),
});

export const saveSettings = internalMutation({
  args: { tailor: v.optional(v.boolean()), agents: v.optional(v.number()), keep: v.optional(v.number()), keepWeek: v.optional(v.number()) },
  handler: async (ctx, changes) => {
    await saveApplicant(ctx, { settings: { ...(await applicant(ctx))?.settings, ...changes } });
    if ((changes.keepWeek ?? 0) < 0) return "Saved. Tell the applicant plainly: research may now use their week faster than it passes, so their ChatGPT plan may run out before the week resets, "
      + "for their own ChatGPT and Codex use and for applications that need the model. keepWeek 0 goes back to the usual pace.";
  },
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
  args: { name: v.string(), storageId: v.id("_storage"), source: v.optional(v.string()), style: v.optional(v.string()), css: v.optional(v.string()), applicationId: v.optional(v.id("applications")) },
  handler: async (ctx, doc) => {
    const app = doc.applicationId && await tracked(ctx, doc.applicationId);
    const file = (await ctx.db.system.get(doc.storageId))!;
    const documentId = await ctx.db.insert("documents", { ...doc, sha256: hex(file.sha256) });
    return { documentId, ...(app && !Object.keys(app.answers ?? {}).length ? { note: "This application has no answers saved yet, so it is not ready: tell the applicant, and go through get_questions with them." } : {}) };
  },
});

/** Storage gives a file's hash in base64, or in hex in tests; documents keep it in hex. */
const hex = (hash: string) => /^[0-9a-f]{64}$/u.test(hash) ? hash : [...atob(hash)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** A document Secretary made: its Markdown source, style and CSS, to revise it. */
export const documentSource = internalQuery({
  args: { id: v.id("documents") },
  handler: async (ctx, { id }) => {
    const d = await ctx.db.get(id);
    if (!d) throw new ConvexError("no such document");
    if (!d.source) throw new ConvexError("this document was uploaded, not made by Secretary, so it has no source");
    return { name: d.name, style: d.style, css: d.css ?? "", source: d.source, application: d.applicationId ?? null };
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
      if (!q || !isCv(q) || !doc || (doc.source && doc.applicationId === id)) continue;
      const made = await cvMadeFor(ctx, id);
      const holds = doc.source ? "a CV made for another application" : "the applicant's own CV";
      notes.push(made
        ? `"${key}" (${q.label}) holds ${holds}, but "${made.name}" (${made._id}) was made for this application: unless they asked for theirs, save that one here once they approve it. Don't make another.`
        : `"${key}" (${q.label}) holds ${holds}. Unless they asked for that, make this role's CV (make_document with this application), show it to them, and save it here once they approve.`);
    }
    if (!missing.length && await tested(ctx, app) === FAILED) notes.push("Everything is answered, but Secretary cannot fill this form correctly yet, and it is being fixed. Say so to the applicant, and fill it once it is fixed; they can still choose to try now.");
    return { ...view((await ctx.db.get(id))!), missing, ...(notes.length ? { notes } : {}) };
  },
});

/**
 * Required questions not yet answered, each with its label, for the agent to ask. A form read as requiring nothing
 * was probably misread, so there a name, an email and a CV count as required.
 */
function missingOf(questions: Question[], packet: Packet) {
  if (!questions.some((q) => q.required))
    questions = questions.map((q) => ({ ...q, required: isCv(q) || /^((first|last|full|given|family) ?)?name\b(?! of)|^e-?mail\b/iu.test(q.label) }));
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
    const missing = missingOf((await ctx.db.get(app.observationId!))!.questions as Question[], await packetOf(ctx, app));
    if (missing.length) throw new ConvexError({ message: "required questions are unanswered", missing });
    const wait = await held(ctx);
    if (wait && (await lapsed(ctx) || (app.runId && (await ctx.db.get(app.runId))?.waits))) throw new ConvexError(`this form cannot be filled yet: ${wait}`);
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
