// What the owner's agent can do with Secretary. mcp.ts offers these.
// What each does with the data is in applicant.ts, documents.ts and projects.ts.
import type { FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { z } from "zod";
import type { ActionCtx } from "../shared/functions";
import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";

/** `reads`: it changes nothing, so a client need not ask before using it. */
type Tool = { description: string; shape: z.ZodRawShape; reads: boolean; run: (ctx: ActionCtx, input: any) => Promise<unknown> };

const look = <S extends z.ZodRawShape>(description: string, shape: S, run: (ctx: ActionCtx, input: z.infer<z.ZodObject<S>>) => Promise<unknown>): Tool =>
  ({ description, shape, reads: true, run });
/** Changes the applicant's data, in one mutation. If it returns nothing, `done` says so, and the agent never reads "null" as a failure. */
const change = (description: string, shape: z.ZodRawShape, mutation: FunctionReference<"mutation", "internal", any, any>, done = "Done."): Tool =>
  ({ description, shape, reads: false, run: async (ctx, input) => (await ctx.runMutation(mutation, input)) ?? done });

/** What went wrong, in words the model can act on. */
export const problem = (e: unknown) => { const data = e instanceof ConvexError ? e.data : (e as Error).message; return typeof data === "string" ? data : JSON.stringify(data); };

/** An object of any keys. Not z.record: OpenAI takes no rule about key names, and warns at every call. */
const map = <T extends z.ZodType>(value: T) => z.object({}).catchall(value);
const app = z.string().describe("application id, from track_application or list_applications");

export const CSS = "CSS over the style, to fit more on the page or change its look, e.g. \"@page { size: letter; margin: 0.3in } h1 { font-size: 26pt } li { margin-bottom: 1pt }\". " +
  "Jake starts as A4 with 0.5in margins, body, h3 11pt, and h4, p and ul 10pt; line-height is 1.24 on body, 1.35 on h3 and h4. To fit more, narrow the margins, line-height (1.15 still reads well) and spacing before the text; keep text at 9pt or more and margins at 0.25in or more, " +
  "and look at the result. @page takes size (A4 or letter; A4 is usual outside North America) and margin. Selectors: body, h1, .contact, h2, h3, h4, .right, p, ul, ol, li, .bullet, a, .contact a, em (.contact is the line under the name, .right the text after |). Fonts: CMU Serif, Arimo. What it cannot use is refused, and says why.";

/** Said when nothing is tracked, since an agent may never be shown the server's instructions (mcp.ts). */
const START = "Nothing is tracked yet. All it takes to start is the address of a job they want: call track_application with it at once. Do not ask for their details or a CV first. " +
  "While Secretary reads the form and tries it with invented answers, there is nothing for them to do; then ask only what that form needs and their profile lacks.";

export const tools: Record<string, Tool> = {
  list_applications: look("What needs the applicant, and where everything is: every application, those waiting on them first. Each has its stage (observing, answering, ready, filling, review, " +
    "applied, closed), who it is waitingFor, what is next, the required questions still missing, and testFill: whether Secretary's own try at filling the form, with invented answers, worked. " +
    "Check it on a schedule of your own while any application is open, and go to the applicant with what has changed: they should not have to ask.", {},
    async (ctx) => {
      const applications = await ctx.runQuery(internal.apply.applicant.listApplications, {});
      return applications.length ? applications : { applications, next: START };
    }),
  track_application: change("Track an application by the job listing's address. Secretary reads its form, in a few minutes, then tries filling it with invented answers to see that it can, never submitting. It needs nothing else: no profile, answers or CV.", { url: z.string() }, internal.apply.applicant.track),
  observe_again: change("Read the form again, if it changed or its listing reopened. While Secretary's researchers fix a form it cannot read, this does nothing.", { id: app },
    internal.apply.applicant.observeAgain, "Reading it again. It takes a few minutes."),
  get_questions: look("The form's questions: key, label, kind, required, options, and what reveals conditional ones. Null while observing.", { id: app },
    (ctx, { id }) => ctx.runQuery(internal.apply.applicant.questions, { id: id as Id<"applications"> })),
  get_profile: look("The applicant's profile (facts that recur across forms) and settings: tailor (true: a CV written for each role, and getting to know them for it; " +
    "false: their own CV as it is; null: not asked yet), agents (how many research agents may work at once; null: 3), keep (on a ChatGPT plan, the percent of the 5-hour window in reserve that research leaves them; null: 20), keepWeek (the same for the week; null: 0), github (whether you can read their GitHub).", {},
    async (ctx) => ({ profile: await ctx.runQuery(internal.apply.applicant.profile, {}), settings: await ctx.runQuery(internal.apply.applicant.settings, {}) })),
  save_settings: change("Save how the applicant wants Secretary to work. tailor: true to write a CV for each role, false to use their own as it is. agents: how many research agents " +
    "may work at once on forms Secretary cannot read or fill; 0 starts no more, and those already working finish. " +
    "keep: on a ChatGPT plan, how much of the 5-hour window research leaves them, in percent in reserve, which is how far use is behind an even pace: it uses only what is beyond that (20 unless set). keepWeek: the same for the week (0 unless set, so research doesn't put the week in deficit). Below 0 lets research run that many percent ahead of the week's pace: before you save that, tell them they may run out before the week resets. If they want forms fixed faster, look at get_spending first: it says what holds research back, so which of these to change. Change agents, keep and keepWeek only when they ask.",
    { tailor: z.boolean().optional(), agents: z.number().int().min(0).max(5).optional(), keep: z.number().int().min(0).max(100).optional(),
      keepWeek: z.number().int().min(-100).max(100).optional() }, internal.apply.applicant.saveSettings, "Saved."),
  save_profile: change("Merge facts into the profile; an empty value removes one.", { facts: map(z.string()) }, internal.apply.applicant.saveProfile),
  document_upload_link: change("A link the applicant opens to upload a document such as their CV. Returns its document id.", { name: z.string() }, internal.apply.applicant.documentLink),
  make_document: { ...look("Make a CV or cover letter, written for this application, as a one-page PDF from Markdown. Style \"jake\" (Jake's resume: " +
    "centred name over one contact line, small-caps section headings, and '### Left text | Right text' rows such as '### **Employer** | City' then " +
    "'#### *Role* | Jun 2025 – Aug 2025') or \"plain\". Style it further with css, over that look. Secretary keeps it as the applicant's document for the application. " +
    "Returns a link to show them, and its document id for save_packet. Refused if it runs past one page.",
    { name: z.string().describe("e.g. \"CV – Acme Technology Graduate\""), markdown: z.string(), style: z.enum(["jake", "plain"]).optional(), css: z.string().optional().describe(CSS), application: app.optional() },
    (ctx, { application, ...doc }) => ctx.runAction(internal.apply.documents.make, { ...doc, applicationId: application as Id<"applications"> | undefined })), reads: false },
  document_source: look("The Markdown, style and CSS of a document Secretary made, to revise it with make_document.", { id: z.string() },
    (ctx, { id }) => ctx.runQuery(internal.apply.applicant.documentSource, { id: id as Id<"documents"> })),
  list_documents: look("The applicant's documents, and a link to each that has been uploaded or made.", {}, (ctx) => ctx.runQuery(internal.apply.applicant.documents, {})),
  github_repositories: look("The repositories on GitHub that Secretary may read, private ones included.", {}, (ctx) => ctx.runAction(internal.apply.projects.repositories, {})),
  github_read: look("Read one of those repositories: without path, its README, languages, top-level files and recent commits; with path, that file or folder.",
    { repo: z.string().describe("owner/name"), path: z.string().optional() }, (ctx, input) => ctx.runAction(internal.apply.projects.read, input)),
  save_project: change("Save something the applicant made, by name: what it is (summary, with what they did and its results), and how it may be spoken of to employers. " +
    "disclosure: \"name\" (by name), \"describe\" (without its name or anything that identifies it; give `described`, the words to use), or \"omit\" (never).",
    { name: z.string(), summary: z.string(), disclosure: z.enum(["name", "describe", "omit"]), repo: z.string().optional(), described: z.string().optional() }, internal.apply.projects.saveProject, "Saved."),
  list_projects: look("The applicant's projects, each with how it may be spoken of.", {}, (ctx) => ctx.runQuery(internal.apply.projects.projects, {})),
  save_packet: change("Save answers: each bound to the question key it answers (a string, or a list where multiple), and document ids for file questions. " +
    "They merge with answers saved before; an empty string removes one. Save as answers come. Returns `missing`, the required questions still unanswered; " +
    "the stage is ready only when none are. Refused, with each question and reason, if an answer is not one of a question's options.",
    { id: app, answers: map(z.union([z.string(), z.array(z.string())])), documents: map(z.string()).optional() }, internal.apply.applicant.savePacket),
  start_fill: change("Fill the form from the saved packet, stopping before submit, in a few minutes. Only at stage ready, and only when the applicant has said they can review now: " +
    "the review is open about ten minutes, and each fill opens a browser.", { id: app }, internal.apply.applicant.startFill),
  get_review_link: look("Once filled: the review page with the live view of the form, where the applicant checks it and submits. Open for about ten minutes, longer while the page is open.", { id: app },
    (ctx, { id }) => ctx.runQuery(internal.apply.applicant.reviewLink, { id: id as Id<"applications"> })),
  mark_applied: change("Record that the applicant submitted. applied false: it was recorded by mistake.", { id: app, applied: z.boolean().optional() }, internal.apply.applicant.markApplied, "Recorded."),
  list_repairs: look("What is being fixed: each form Secretary could not read or fill, what went wrong, whether a research agent is on it and what it last said, and what was fixed this week. " +
    "Agents start by themselves when something breaks, and stop when they have tried a fix. If the applicant asks why a fix is taking a while, give them whyItCanBeSlow.", {},
    (ctx) => ctx.runQuery(internal.improve.research.repairs, {})),
  get_spending: look("What Secretary has cost on the model and sandboxes, in the last 24 hours and 30 days: on applying, and on research, which is it getting better at forms. " +
    "Also the limit on research in any 24 hours, what is left of it, and how the applicant changes it. Applying has no limit. On a ChatGPT plan, also what is used of each window, how much is in reserve or in deficit, and pace: why that many agents may work now, in words to give the applicant. " +
    "Research includes tries with invented answers, so a cost there does not mean that a research agent has worked: list_repairs says whether one has.", {},
    (ctx) => ctx.runQuery(internal.shared.costs.spending, {})),
};
