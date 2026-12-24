// The pool of forms and the held-out set.
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "./functions";
import { sha256 } from "./lib";

export const HOLDOUT_SHARE = 0.2;

export function normalizeUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new ConvexError(`not a web address: ${raw.slice(0, 200)}`); }
  if (!/^https?:$/u.test(u.protocol)) throw new ConvexError("a listing's address starts with https://");
  u.hash = "";
  return u.toString().replace(/\/$/, "");
}

// Application systems by host suffix. A form on any other host is its own system, named by its registrable host.
const SYSTEMS = ["greenhouse.io", "lever.co", "ashbyhq.com", "myworkdayjobs.com", "smartrecruiters.com", "workable.com",
  "bamboohr.com", "jobvite.com", "icims.com", "recruitee.com", "teamtailor.com", "personio.de", "personio.com",
  "breezy.hr", "jazzhr.com", "applytojob.com", "successfactors.com", "taleo.net", "rippling.com", "pinpointhq.com", "dover.com"];

const systemHost = (host: string) => SYSTEMS.find((s) => host === s || host.endsWith(`.${s}`));

/** What in a form's address says whose it is: the employer's site, or its place on an application system, and the job's number. */
export function givesAway(url: string): string[] {
  const { hostname, pathname } = new URL(url), path = pathname.split("/").filter(Boolean);
  const together = systemHost(hostname) && /^(www|jobs|job-boards|boards|apply|ats|app)\./.test(hostname); // employers share the host
  return [together ? `${hostname}/${path[0]}` : hostname, ...path.filter((p) => /\d{6}|^[\da-f]{8}-/i.test(p))];
}

/** The system's name if it is one many employers use; null for an employer's own, whose name would say who they are. */
export const sharedSystem = (url: string) => (systemHost(new URL(url).hostname) ? systemOf(url) : null);

export function systemOf(url: string): string {
  const host = new URL(url).hostname, known = systemHost(host);
  return (known ?? host.split(".").slice(-2).join(".")).split(".")[0];
}

/**
 * The form for an address, added to the pool if new. Held out for good, decided when added:
 * by a hash of the address (about one in five), and also when its application system reaches three
 * forms without a held-out one, so every system with three or more forms has one the researcher never sees.
 */
export async function formFor(ctx: MutationCtx, raw: string): Promise<Id<"forms">> {
  const url = normalizeUrl(raw);
  const found = await ctx.db.query("forms").withIndex("by_url", (q) => q.eq("url", url)).unique();
  if (found) return found._id;
  const system = systemOf(url);
  const same = await ctx.db.query("forms").withIndex("by_system", (q) => q.eq("system", system)).collect();
  const byHash = parseInt((await sha256(url)).slice(0, 8), 16) / 0xffffffff < HOLDOUT_SHARE;
  const holdout = byHash || (same.length >= 2 && !same.some((f) => f.holdout));
  return ctx.db.insert("forms", { url, system, holdout });
}
