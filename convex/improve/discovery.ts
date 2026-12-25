// New forms to practise on, found once a day while research is on (crons.ts) and used for no applicant: public indexes of listings
// are read, each candidate is confirmed against the employer's own application system, and at most two are admitted, each
// with its first survey queued in the same step. It creates no application, and no one is told. The owner can queue one by hand (`practise`).
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction, internalMutation, internalQuery } from "../shared/functions";
import { formFor, normalizeUrl } from "../shared/forms";
import { researchLeft, researchOn } from "../shared/costs";
import { currentVersion, queueRun, surveyPending } from "../shared/lib";
import { candidates, posting, verified } from "./listings";

const INDEXES = ["https://raw.githubusercontent.com/TrakkerHQ/swe-jobs/main/data/jobs.json",
  "https://raw.githubusercontent.com/dreamworkhq/Open-Tech-Internships-2027/main/data/international-listings.json"];
const MAX_PROBES = 25;
const DAILY_LIMIT = 2;
const BACKLOG_LIMIT = 3;

export const known = internalQuery({ args: {}, handler: async (ctx) => (await ctx.db.query("forms").collect()).map((form) => form.url) });

export const admit = internalMutation({
  args: { url: v.string() },
  handler: async (ctx, { url: raw }) => {
    const url = normalizeUrl(raw);
    if (await ctx.db.query("forms").withIndex("by_url", (q) => q.eq("url", url)).unique()) return "known";
    if (!researchOn() || await researchLeft(ctx) <= 0) return "research is off, or has spent its day's limit";
    const recent = await ctx.db.query("forms").filter((q) => q.gt(q.field("_creationTime"), Date.now() - 86_400_000)).take(DAILY_LIMIT);
    if (recent.length >= DAILY_LIMIT) return "daily limit";
    const incidents = await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", "open")).collect();
    const rereading = await ctx.db.query("incidents").withIndex("by_status", (q) => q.eq("status", "rereading")).collect();
    const activeSurveys = [];
    for (const status of ["queued", "running"] as const) {
      activeSurveys.push(...(await ctx.db.query("runs").withIndex("by_status", (q) => q.eq("status", status)).collect())
        .filter((r) => r.kind === "survey" && !r.trial && !r.evaluationId));
    }
    if (incidents.length + rereading.length + activeSurveys.length >= BACKLOG_LIMIT) return "backlog limit";
    const formId = await formFor(ctx, url);
    const { holdout } = (await ctx.db.get(formId))!;
    await queueRun(ctx, { formId, holdout, kind: "survey", version: await currentVersion(ctx), why: "discovery" });
    return "queued";
  },
});

/**
 * For the owner: read this form now, new or known, as a practice form. The limits above are for what is found unasked, so none applies.
 * A failure opens an incident, as any reading by the current version does. A held-out form is not named as one.
 */
export const practise = internalMutation({
  args: { url: v.string() },
  handler: async (ctx, { url }) => {
    const formId = await formFor(ctx, url), version = await currentVersion(ctx);
    if (await surveyPending(ctx, formId, version)) return "already queued";
    const { holdout } = (await ctx.db.get(formId))!;
    await queueRun(ctx, { formId, holdout, kind: "survey", version, why: "discovery" });
    return "queued";
  },
});

async function publicJson(url: string) {
  const res = await fetch(url, { redirect: "manual", headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`); // a redirect too: only the address itself is trusted
  const text = await res.text();
  if (text.length > 8 * 1024 * 1024) throw new Error("feed too large"); // the indexes fit well below this
  return JSON.parse(text);
}

export const discover = internalAction({
  args: {},
  handler: async (ctx): Promise<{ eligible: number; probes: number; admitted: string[] }> => {
    const known = new Set((await ctx.runQuery(internal.improve.discovery.known, {})).map((url) => posting(url)?.identity ?? url));
    const reads = await Promise.allSettled(INDEXES.map(publicJson));
    for (const r of reads) if (r.status === "rejected") console.error(`public index unavailable: ${r.reason}`);
    const listings = reads.flatMap((r) => r.status === "fulfilled" ? candidates(r.value) : []).sort((a, b) => b.date.localeCompare(a.date));
    const rateLimited = new Set<string>(), admitted: string[] = [];
    let probes = 0;
    for (const listing of listings) {
      if (probes >= MAX_PROBES || admitted.length >= DAILY_LIMIT) break;
      const ats = posting(listing.url);
      if (!ats || known.has(ats.identity)) continue;
      // Greenhouse exposes a city string, not a country field; require UK confirmation from the index too.
      if (ats.kind === "greenhouse" && !listing.countryConfirmed) continue;
      const host = new URL(ats.endpoint).hostname;
      if (rateLimited.has(host)) continue;
      known.add(ats.identity);
      probes++;
      let open: boolean;
      try { open = verified(ats, await publicJson(ats.endpoint)); } catch (e) {
        if (String(e).includes("HTTP 429")) rateLimited.add(host);
        console.error(`posting verification failed (${ats.kind}): ${e}`);
        continue;
      }
      if (!open) continue;
      const result = await ctx.runMutation(internal.improve.discovery.admit, { url: ats.url });
      if (result === "queued") admitted.push(ats.url);
      else if (result !== "known") break; // a limit
    }
    return { eligible: listings.length, probes, admitted };
  },
});
