// Helpers shared by Convex functions: tokens, run authentication, the current version, the thread.
import { ConvexError } from "convex/values";
import { randomToken } from "./token";
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import type { MutationCtx, QueryCtx } from "./functions";

export async function sha256(data: string | ArrayBuffer): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export { randomToken };

/** A sandbox runner holds only its own run's secret. */
export async function runAuth(ctx: QueryCtx, runId: Id<"runs">, secret: string): Promise<Doc<"runs">> {
  const run = await ctx.db.get(runId);
  if (!run || run.secret !== secret) throw new ConvexError("bad run secret");
  return run;
}

/** The current version: the base branch's commit. */
export async function currentVersion(ctx: QueryCtx): Promise<string> {
  const b = await ctx.db.query("base").first();
  if (!b) throw new ConvexError("no base branch yet: convex/improve/issues.ts reads it from GitHub every minute, once it can reach GitHub");
  return b.sha;
}

/** Secretary trying a form it has just read, with invented answers (improve/testfill.ts). */
export const isTestFill = (r: Doc<"runs">) => r.kind === "fill" && !r.applicationId && !r.trial && !r.evaluationId;

export async function queueRun(ctx: MutationCtx, run: Omit<Doc<"runs">, "_id" | "_creationTime" | "status" | "secret" | "files">) {
  const id = await ctx.db.insert("runs", { ...run, status: "queued", secret: randomToken(), files: [] });
  await launchSoon(ctx);
  return id;
}

/** Look now for runs there is room to start. Nothing starts while SECRETARY_IMAGE is unset: that is the off switch. */
export const launchSoon = async (ctx: MutationCtx) => { if (process.env.SECRETARY_IMAGE) await ctx.scheduler.runAfter(0, internal.shared.runs.launch, {}); };

/** A survey of this form by this version is already queued or running. */
export async function surveyPending(ctx: QueryCtx, formId: Id<"forms">, version: string) {
  for (const status of ["queued", "running"] as const)
    if ((await ctx.db.query("runs").withIndex("by_status", (q) => q.eq("status", status)).collect())
      .some((r) => r.kind === "survey" && r.formId === formId && r.version === version)) return true;
  return false;
}

const FIRST = "amber ashen azure bold brass brisk bronze calm clear cobalt copper coral crisp dusky early fair fleet frosty gentle gilded golden hazel indigo ivory jade keen late lively lunar mellow misty mossy nimble noble olive opal pale patient plain quiet rapid ruby russet sable scarlet silver sleek slate solar steady still stormy sturdy sunny swift teal tidal topaz umber velvet vivid warm wild windy".split(" ");
const LAST = "badger bison bittern bream carp cicada condor coot crane cricket curlew dace dingo dormouse dove eagle egret eider elk falcon ferret finch fox gannet gecko grebe grouse hare hawk heron hobby ibex ibis jackdaw jay kestrel kite lark linnet lynx marten merlin mole moth newt osprey otter owl petrel pike pipit plover puffin quail raven robin seal shrew siskin snipe stoat swallow tern wren".split(" ");
/** A session's name, for people and for other sessions: two words that follow from its id, which stays the record. */
export function nameOf(session: string) {
  let h = 2166136261; // FNV-1a, which needs no waiting
  for (const c of session) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return `${FIRST[h % FIRST.length]}-${LAST[(h >>> 12) % LAST.length]}`;
}
/** How a researcher signs on the thread, so the others can tell who is speaking. */
export const researcher = (session: string) => `researcher ${nameOf(session)}`;

export const post = (ctx: MutationCtx, author: string, text: string) => ctx.db.insert("thread", { author, text });

/** A problem in the sealed core, for the owner. Also posted on the thread, so the researcher knows. */
export async function report(ctx: MutationCtx, from: string, text: string) {
  await ctx.db.insert("reports", { from, text });
  await post(ctx, from, `Reported to the owner: ${text}`);
}
