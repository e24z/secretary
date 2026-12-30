// Telling the owner's agent (a dot, OpenClaw) when something happens, so it needn't keep looking: MCP
// Events, the webhook kind (https://modelcontextprotocol.io/seps/3415-events-extension). An agent subscribes at /mcp (mcp.ts)
// and says where to post; `publish` says what happened; webhook.ts posts it, signed with the agent's own secret.
// There is one event, so one subscription hears everything. Where OpenAI's page and the standard differ, this does what
// OpenAI's says (https://developers.openai.com/plugins/build/mcp-events): OpenClaw follows it too.
import { v } from "convex/values";
import { ProtocolError } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ActionCtx, internalMutation, internalQuery, type MutationCtx } from "../shared/functions";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { sha256 } from "../shared/lib";
import { randomToken } from "../shared/token";

const NAME = "application.updated", DAY = 24 * 60 * 60_000, MINUTE = 60_000;
const INVALID = -32602, CALLBACK = -32015, UNKNOWN = -32023, UNSUPPORTED = -32026;

export const STUCK = "Secretary has not managed to fix itself for this form. The applicant can apply on the employer's own page meanwhile. What is wrong needs a person, or a coding agent in their copy of Secretary.";
/** Everything Secretary tells anyone unasked. `when`: what sets it off. `message`: what the agent is told, as plain fact; what to do about it is theirs to decide. */
const happenings = {
  formRead: { when: "Secretary has read a form the applicant is waiting for", message: "Secretary has read the form. Its questions can be answered now." },
  formUnreadable: { when: "Secretary could not read a form the applicant is waiting for",
    message: "Secretary could not read the form. Its researchers are working on it, and there will be another event if they succeed." },
  testFillFailed: { when: "Secretary tried a form it had read, with invented answers, and could not fill it correctly",
    message: "Secretary tried filling the form with invented answers and could not do it correctly yet. Its researchers are working on it, and there will be another event if they succeed. The applicant's answers can be collected meanwhile." },
  listingClosed: { when: "a listing the applicant chose turns out to be closed", message: "The page says the listing has closed." },
  review: { when: "a form is filled and ready to check", message: "The form is filled and not submitted. The applicant can check it and submit it from its review link, open for about ten minutes." },
  fillFailed: { when: "a fill the applicant asked for ended before review", message: "The fill ended before the form was ready to check. Nothing was submitted. The failure is being looked into." },
  waits: { when: "reading or filling a form needs the model, whose account has reached its limit",
    message: "This form needs the model, and the account that pays for it has reached its limit, so it waits. Nothing is broken, and nothing was submitted. Reading it goes on by itself. For filling it, there will be another event when it can be. list_applications says when Secretary looks again." },
  goesOn: { when: "a fill that ended because of that limit can be started again", message: "The model answers again, so Secretary can fill this form when the applicant can review it (start_fill)." },
  fixStuck: { when: "Secretary has tried several times to fix itself for a form and is getting nowhere, or found that it can't do it alone", message: STUCK },
  fillFixed: { when: "Secretary can now fill a form it could not",
    message: "Secretary can now fill this form. Read it again first (observe_again), in case the fix changed how it is read; the answers are kept." },
};
export const NO_ONE_FIXING = "Secretary could not read the form. No one is fixing it. The applicant can apply on the employer's own page.";

const definition = () => {
  const told = Object.entries(happenings);
  return {
    name: NAME, delivery: ["webhook"],
    description: "Something happened to one of the applicant's job applications that they should hear of: its form was read or could not be, "
      + "its listing closed, a filled form is ready for them to check (open about ten minutes, so tell them at once), Secretary could not fill it, or now can, or it has to wait for the model.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    payloadSchema: { type: "object", additionalProperties: false, required: ["what", "message", "application", "listing"], properties: {
      what: { type: "string", enum: told.map(([name]) => name), description: told.map(([name, t]) => `${name}: ${t.when}.`).join(" ") },
      message: { type: "string", description: "What happened, in words." },
      application: { type: "string", description: "The application's id, for Secretary's tools." },
      listing: { type: "string", description: "The job listing's address." },
    } },
  };
};

const which = { name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() };
export const params = {
  list: z.looseObject({}).optional(),
  subscribe: z.looseObject({ ...which, delivery: z.looseObject({ mode: z.string(), url: z.string(), secret: z.string() }), ttlMs: z.number().nullish() }),
  unsubscribe: z.looseObject({ ...which, delivery: z.looseObject({ url: z.string() }) }),
};

const list = () => ({ resultType: "complete", events: [definition()] });

/** The subscription's id: the same for the same agent address, however often it asks. */
function named(p: { name: string; arguments?: object; delivery: { url: string } }) {
  if (p.name !== NAME) throw new ProtocolError(UNKNOWN, `There is no event "${p.name}"; there is ${NAME}.`, { kind: "event" });
  if (Object.keys(p.arguments ?? {}).length) throw new ProtocolError(INVALID, `${NAME} takes no arguments.`);
  return sha256(JSON.stringify([p.delivery.url, NAME, {}])).then((hash) => `sub_${hash.slice(0, 32)}`);
}

function checked({ mode, url, secret }: { mode: string; url: string; secret: string }) {
  if (mode !== "webhook") throw new ProtocolError(UNSUPPORTED, "Only webhook delivery is offered.", { feature: "deliveryMode", value: mode });
  const to = URL.canParse(url) ? new URL(url) : null;
  if (to?.protocol !== "https:" || to.username || to.password || to.hash) throw new ProtocolError(INVALID, "delivery.url must be an https address, without credentials or a fragment.");
  const key = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1] ?? "";
  const bytes = Math.floor((key.replace(/=+$/, "").length * 3) / 4);
  if (key.length % 4 || bytes < 24 || bytes > 64) throw new ProtocolError(INVALID, "delivery.secret must be whsec_ and the base64 of 24 to 64 bytes.");
}

/** What /mcp answers to each event method. */
export function methods(ctx: ActionCtx) {
  return {
    list,
    async subscribe(p: z.infer<typeof params.subscribe>) {
      const id = await named(p), { url, secret } = p.delivery;
      checked(p.delivery);
      // An address that never asked must not be posted to: it first echoes a challenge. Asked once per address while subscribed.
      if (!await ctx.runQuery(internal.apply.events.live, { id })) {
        const reason = await ctx.runAction(internal.apply.webhook.verify, { id, url, secret });
        if (reason) throw new ProtocolError(CALLBACK, "The callback address did not confirm that it wants these events.", { reason });
      }
      const until = Date.now() + Math.min(DAY, Math.max(MINUTE, p.ttlMs ?? DAY));
      await ctx.runMutation(internal.apply.events.keep, { id, url, secret, until });
      return { resultType: "complete", id, refreshBefore: new Date(until).toISOString(), cursor: null, truncated: false };
    },
    async unsubscribe(p: z.infer<typeof params.unsubscribe>) {
      await ctx.runMutation(internal.apply.events.drop, { id: await named(p) });
      return { resultType: "complete" };
    },
  };
}

/** A subscription still in force. */
export const live = internalQuery({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const s = await ctx.db.query("subscriptions").withIndex("by_name", (q) => q.eq("id", id)).unique();
    return s && s.until > Date.now() ? { url: s.url, secrets: [s.secret, ...(s.previous ? [s.previous] : [])] } : null;
  },
});

export const keep = internalMutation({
  args: { id: v.string(), url: v.string(), secret: v.string(), until: v.number() },
  handler: async (ctx, { secret, ...s }) => {
    const old = await ctx.db.query("subscriptions").withIndex("by_name", (q) => q.eq("id", s.id)).unique();
    // A new secret replaces the old one; until the next refresh, posts are signed with both.
    if (old) await ctx.db.patch("subscriptions", old._id, { until: s.until, secret, previous: old.secret === secret ? undefined : old.secret });
    else await ctx.db.insert("subscriptions", { ...s, secret });
  },
});

export const drop = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => {
    const s = await ctx.db.query("subscriptions").withIndex("by_name", (q) => q.eq("id", id)).unique();
    if (s) await ctx.db.delete("subscriptions", s._id);
  },
});

/** Something happened to an application: post it to every agent subscribed. */
export async function publish(ctx: MutationCtx, what: keyof typeof happenings, applicationId: Id<"applications">, message = happenings[what].message) {
  const app = (await ctx.db.get(applicationId))!;
  for (const s of await ctx.db.query("subscriptions").collect()) {
    if (s.until <= Date.now()) { await ctx.db.delete("subscriptions", s._id); continue; }
    // One id per post, for both `eventId` and `webhook-id`: OpenAI wants them equal, the standard wants the latter unique.
    const body = JSON.stringify({ eventId: `evt_${randomToken()}`, name: NAME, timestamp: new Date().toISOString(), cursor: null,
      data: { what, message, application: app._id, listing: app.url } });
    await ctx.scheduler.runAfter(0, internal.apply.webhook.deliver, { id: s.id, body, tries: 0 });
  }
}
