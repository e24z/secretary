"use node";
// Posts to the addresses agents subscribed with (events.ts), signed as Standard Webhooks asks. It needs Node to
// choose the address it connects to: only a public one, checked as it connects, and it follows no redirects.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { v } from "convex/values";
import { Webhook } from "standardwebhooks";
import { internalAction } from "../shared/functions";
import { internal } from "../_generated/api";

const SECONDS = 1000, WAITS = [5, 30, 120, 420].map((s) => s * SECONDS); // a review link lasts ten minutes; later is no use

const reserved = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24],
  ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as const) reserved.addSubnet(net, bits);
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) reserved.addSubnet(net, bits, "ipv6");
const global6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
/** An address anyone on the internet could reach. */
export const isPublic = (ip: string) => isIP(ip) === 4 ? !reserved.check(ip) : isIP(ip) === 6 && global6.check(ip, "ipv6") && !reserved.check(ip, "ipv6");

const publicOnly: LookupFunction = (host, options, done) => lookup(host, { ...options, all: true }, (error, found) => {
  if (error) return done(error, "", 0);
  if (!found.length || !found.every((a) => isPublic(a.address))) return done(Object.assign(new Error("not a public address"), { code: "ECONNREFUSED" }), "", 0);
  if (options.all) (done as unknown as (e: null, all: typeof found) => void)(null, found);
  else done(null, found[0].address, found[0].family);
});

/** The standard's words for why a post failed; never anything the address itself said. */
type Failure = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed";
type Answer = { status: number; body: string } | { failed: Failure };

function post(url: string, id: string, secrets: string[], message: string, body: string): Promise<Answer> {
  const at = new Date(), to = new URL(url), host = to.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isPublic(host)) return Promise.resolve({ failed: "connection_refused" }); // no name to look up, so not checked below
  return new Promise((resolve) => {
    const r = request(to, { method: "POST", lookup: publicOnly, signal: AbortSignal.timeout(10 * SECONDS), headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(body), "webhook-id": message, "webhook-timestamp": String(Math.floor(at.getTime() / 1000)),
      "webhook-signature": secrets.map((s) => new Webhook(s).sign(message, at, body)).join(" "), "x-mcp-subscription-id": id } }, (res) => {
      let said = "";
      res.setEncoding("utf8").on("data", (part: string) => { if (said.length < 10_000) said += part; })
        .on("end", () => resolve({ status: res.statusCode!, body: said })).on("error", () => resolve({ failed: "timeout" }));
    });
    r.on("error", (e: NodeJS.ErrnoException) => resolve({ failed: e.name === "AbortError" || e.name === "TimeoutError" || e.code === "ETIMEDOUT" ? "timeout"
      : /CERT|TLS|SSL|SELF_SIGNED|EPROTO/.test(e.code ?? "") ? "tls_error" : "connection_refused" }));
    r.end(body);
  });
}
const ok = (a: Answer) => "status" in a && a.status >= 200 && a.status < 300;
const why = (a: Answer): Failure => "failed" in a ? a.failed : a.status >= 500 ? "http_5xx" : "http_4xx";

/** Whether an address wants these events: it must echo a challenge. Null if it does, else why not. */
export const verify = internalAction({
  args: { id: v.string(), url: v.string(), secret: v.string() },
  handler: async (_, { id, url, secret }): Promise<string | null> => {
    const challenge = randomBytes(32).toString("base64url");
    const a = await post(url, id, [secret], `msg_verification_${randomBytes(16).toString("hex")}`, JSON.stringify({ type: "verification", challenge }));
    if (!ok(a)) return why(a);
    let echoed: unknown;
    try { echoed = JSON.parse((a as { body: string }).body)?.challenge; } catch { /* not JSON: not an echo */ }
    const said = Buffer.from(typeof echoed === "string" ? echoed : ""), asked = Buffer.from(challenge);
    return said.length === asked.length && timingSafeEqual(said, asked) ? null : "challenge_failed";
  },
});

/** One event to one subscriber, tried again for about ten minutes. */
export const deliver = internalAction({
  args: { id: v.string(), body: v.string(), tries: v.number() },
  handler: async (ctx, { id, body, tries }): Promise<void> => {
    const s = await ctx.runQuery(internal.apply.events.live, { id });
    if (!s) return;
    const a = await post(s.url, id, s.secrets, JSON.parse(body).eventId, body);
    if (ok(a) || ("status" in a && [410, 413].includes(a.status))) return;
    if (tries < WAITS.length) await ctx.scheduler.runAfter(WAITS[tries], internal.apply.webhook.deliver, { id, body, tries: tries + 1 });
    else console.error(`an event could not be posted to subscription ${id}: ${why(a)}`);
  },
});
