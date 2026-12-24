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
  if (!b) throw new ConvexError("no base branch yet: convex/improve/issues.ts reads it from GitHub every minute, once GITHUB_TOKEN is set");
  return b.sha;
}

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

export const post = (ctx: MutationCtx, author: string, text: string) => ctx.db.insert("thread", { author, text });

/** A problem in the sealed core, for the owner. Also posted on the thread, so the researcher knows. */
export async function report(ctx: MutationCtx, from: string, text: string) {
  await ctx.db.insert("reports", { from, text });
  await post(ctx, from, `Reported to the owner: ${text}`);
}
