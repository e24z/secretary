// What everything cost, and why: a row for each model call and each box, as it ends (schema.ts).
// `npx convex run shared/costs:report` adds it up; with '{"days": 7}', for the last week. Not here: Convex's own bill, which is per
// month, and the owner's agent, which is theirs. Prices are in shared/prices.ts.
// A model call on a ChatGPT plan costs nothing more: its row says so (`plan`), keeps the list price to show its size, and no sum or limit counts it.
import { v } from "convex/values";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./functions";
import type { Doc } from "../_generated/dataModel";
import { boxUsd, modelUsd, onModal } from "./prices";
import { researches } from "./repo";
import { onPlan, quotaView, sessionsNow, slow } from "./quota";

const plan = async (ctx: QueryCtx) => await onPlan(ctx) ? { plan: true } : {};
const paid = (r: Doc<"costs">) => r.plan ? 0 : r.usd;

/** Secretary's own model calls. */
export const own = internalMutation({
  args: { model: v.string(), input: v.number(), cached: v.number(), output: v.number() },
  handler: async (ctx, { model, ...t }) => { await ctx.db.insert("costs", { trigger: "research", what: "model", model, ...t, usd: modelUsd(model, t), ...await plan(ctx) }); },
});

/** What a run used: each model, as the run's own code counted it, and its box from `from` until now. */
export async function ofRun(ctx: MutationCtx, run: Doc<"runs">, from: number, spent: { model: string; input: number; cached: number; output: number; usd: number }[] = []) {
  const whose = { trigger: run.why ?? "research" as const, runId: run._id }, seconds = Math.max(0, Date.now() - from) / 1000;
  for (const s of spent) await ctx.db.insert("costs", { ...whose, what: "model", ...s, ...await plan(ctx) });
  await ctx.db.insert("costs", { ...whose, what: "box", seconds, usd: boxUsd(seconds) });
}

/** What a research session used. */
export async function ofSession(ctx: MutationCtx, s: Doc<"research">) {
  const seconds = (Date.now() - s._creationTime) / 1000;
  await ctx.db.insert("costs", { trigger: "research", what: "model", model: s.model, ...s.tokens, usd: s.costUsd, ...await plan(ctx) });
  await ctx.db.insert("costs", { trigger: "research", what: "box", seconds, usd: boxUsd(seconds) });
}

/** How many research sessions may run at once: the applicant's agent sets it (save_settings), and 0 stops new ones. */
export const sessionLimit = async (ctx: QueryCtx) => (await ctx.db.query("applicant").unique())?.settings?.agents ?? 3;
/** Whether Secretary works on itself: it has its GitHub App, and its sessions aren't set to none. */
export const researchOn = async (ctx: QueryCtx) => researches() && await sessionLimit(ctx) > 0;
export const dayLimit = () => Number(process.env.RESEARCH_DAY_USD ?? 10);
/** The most research may spend on boxes in 31 days. Modal gives $30 a month, for everything: half of it stays for applying. */
const monthLimit = () => Number(process.env.RESEARCH_MONTH_BOX_USD ?? (onModal() ? 15 : Infinity));
const MONTH = 31;
async function boxesLeft(ctx: QueryCtx) {
  if (monthLimit() === Infinity) return Infinity;
  const rows = await ctx.db.query("costs").withIndex("by_creation_time", (q) => q.gt("_creationTime", Date.now() - MONTH * 86_400_000)).collect();
  return monthLimit() - rows.reduce((sum, r) => sum + (r.trigger === "research" && r.what === "box" ? r.usd : 0), 0);
}

/** What Secretary may still spend on getting better (RESEARCH_DAY_USD in any 24 hours): sessions, their runs and boxes, and
 * test fills; and of a month's boxes, if that is less. On a ChatGPT plan, the day's is boxes alone. A run counts once it ends, so those already going when it runs out can take it slightly over. */
export async function researchLeft(ctx: QueryCtx) {
  const rows = await ctx.db.query("costs").withIndex("by_creation_time", (q) => q.gt("_creationTime", Date.now() - 86_400_000)).collect();
  const now = await ctx.db.query("research").withIndex("by_status", (q) => q.eq("status", "running")).collect();
  return Math.min(await boxesLeft(ctx), dayLimit() - (await onPlan(ctx) ? 0 : now.reduce((sum, s) => sum + s.costUsd, 0))
    - rows.reduce((sum, r) => sum + (r.trigger === "research" ? paid(r) : 0), 0));
}

/** For the owner's agent: what was spent lately, on what, and the limit on research. */
export const spending = internalQuery({
  args: {},
  handler: async (ctx) => {
    const usd = (n: number) => Number(n.toFixed(2)), improves = (r: Doc<"costs">) => r.trigger === "research";
    const over = async (days: number) => {
      const rows = await ctx.db.query("costs").withIndex("by_creation_time", (q) => q.gt("_creationTime", Date.now() - days * 86_400_000)).collect();
      const sum = (which: Doc<"costs">[]) => usd(which.reduce((n, r) => n + paid(r), 0));
      return { applyingUsd: sum(rows.filter((r) => !improves(r))), researchUsd: sum(rows.filter(improves)) };
    };
    return { last24Hours: await over(1), last30Days: await over(30),
      research: { on: await researchOn(ctx), agentsAtOnce: await sessionLimit(ctx), agentsAllowedNow: await sessionsNow(ctx, await sessionLimit(ctx)), limitUsdIn24Hours: dayLimit(), leftUsd: usd(Math.max(0, await researchLeft(ctx))),
        toChangeLimit: "in their copy of the repository: npx convex env set RESEARCH_DAY_USD <dollars>", toChangeAgents: "save_settings, agents; 0 stops them" },
      ...(onModal() ? { sandboxes: { on: "Modal", freeUsdAMonth: 30, researchMayUseUsdIn31Days: monthLimit(), researchLeftUsd: usd(Math.max(0, await boxesLeft(ctx))),
        note: "the rest is for applying. Nothing is charged past the free credit if their Workspace budget at modal.com/settings/usage is $30; Secretary can't see whether it is" } } : {}),
      ...await quotaView(ctx, await sessionLimit(ctx)),
      ...(await researchOn(ctx) ? { whyResearchCanBeSlow: await slow(ctx, dayLimit()) } : {}),
      researchCovers: "Secretary's own tries at reading and filling forms with invented answers, as well as its research agents; list_repairs says whether an agent has worked",
      notCounted: `Convex's own bill, and you${await onPlan(ctx) ? "; model calls use their ChatGPT plan, so only sandboxes cost dollars" : ""}` };
  },
});

export const report = internalQuery({
  args: { days: v.optional(v.number()) },
  handler: async (ctx, { days }) => {
    const since = days ? Date.now() - days * 86_400_000 : 0;
    const rows = await ctx.db.query("costs").withIndex("by_creation_time", (q) => q.gte("_creationTime", since)).collect();
    const sum = (key: (r: Doc<"costs">) => string) => {
      const out: Record<string, { usd: number; count: number }> = {};
      for (const r of rows) { const o = (out[key(r)] ??= { usd: 0, count: 0 }); o.usd += paid(r); o.count++; }
      return Object.fromEntries(Object.entries(out).sort(([, a], [, b]) => b.usd - a.usd).map(([k, o]) => [k, { usd: Number(o.usd.toFixed(4)), count: o.count }]));
    };
    return { byTrigger: sum((r) => r.trigger),
      byTriggerAndKind: sum((r) => `${r.trigger}, ${r.what}${r.model ? ` ${r.model}` : ""}${r.plan ? ", on the ChatGPT plan" : ""}`) };
  },
});
