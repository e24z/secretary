"use node";
// Starts a box: one E2B sandbox for one survey, fill or research session. The image is this repository
// (Dockerfile, built by `npm run image`, named by SECRETARY_IMAGE): the system, the dependencies and the fixed part.
// All that is added is workspace/ at the version it runs, from GitHub. When its program ends, the box asks to be closed (`close`).
//
// What a box may reach is E2B's to enforce, and this is the whole of it:
//   the model    E2B adds the key to each request on its way out, so no key is in it. With a ChatGPT
//                plan the key lasts an hour, and is replaced in boxes already running (`renewed`);
//   a survey, a fill with invented data, a research session: any website, as no one's data is there;
//   an applicant's fill: Secretary's records, the form's own site, and the hosts the form's survey reached. The survey ran
//                with no one's data, so those are the ones the page needs. This does not stop code sending answers through
//                a host the page itself uses, or hiding them in the names it looks up: Google's name server stays open.
// What can reach a box: its live view, if it has one, and nothing else. Chrome's own port stays inside.
import { randomBytes } from "node:crypto";
import { Sandbox } from "e2b";
import { v } from "convex/values";
import { action, internalAction, type ActionCtx } from "./functions";
import { inference } from "./chatgpt";
import { probe } from "./limit";
import { api, internal } from "../_generated/api";
import { REPO, researchConfig, researcherName, tarball } from "./repo";
import { reachable } from "./reach";

const LIFE_MS = 60 * 60_000; // the longest E2B's free plan lets one run; a box that never asks to be closed ends then
const CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"; // where E2B puts its own, so that it can add the key

/** E2B's rule that adds the key to requests to the model. */
const adding = (host: string, key: string) => ({ [host]: [{ transform: { headers: { Authorization: `Bearer ${key}` } } }] });

/** Start `program` (src/<program>.ts) in a box. `only`: the domains it may reach; without it, any. `live`: with a live view, whose address is returned. */
async function start(ctx: ActionCtx, program: "runner" | "session", version: string, env: Record<string, string>, o: { only?: string[]; live?: boolean } = {}): Promise<string | null> {
  const { base: model, key, chatgpt } = await inference(ctx), host = new URL(model).hostname, vnc = o.live ? randomBytes(6).toString("hex") : "";
  const workspace = await tarball(version), box = randomBytes(16).toString("hex");
  const sb = await Sandbox.create(process.env.SECRETARY_IMAGE!, { // signs in with E2B_API_KEY
    timeoutMs: LIFE_MS, metadata: { box, ...(chatgpt ? { model: "chatgpt" } : {}) },
    network: {
      allowOut: o.only ? [host, ...o.only] : ["*"], denyOut: ({ allTraffic }) => [allTraffic],
      rules: adding(host, key),
      allowPublicTraffic: !!o.live, exposeLocalhostPorts: false,
    },
  });
  try {
    await sb.files.write("/tmp/version.tgz", new Blob([new Uint8Array(workspace)]));
    await sb.commands.run("tar -xzf /tmp/version.tgz -C /app --strip-components=1 --wildcards '*/workspace'", { user: "root" });
    const running = await sb.commands.run("exec bash /app/src/start.sh", { user: "root", background: true, timeoutMs: 0, envs: { ...env, BOX: box, PROGRAM: program,
      CONVEX_URL: process.env.CONVEX_CLOUD_URL!, INFERENCE_BASE_URL: model, VNC_PASSWORD: vnc,
      NODE_EXTRA_CA_CERTS: CERTIFICATES, SSL_CERT_FILE: CERTIFICATES, CURL_CA_BUNDLE: CERTIFICATES, REQUESTS_CA_BUNDLE: CERTIFICATES } });
    await running.disconnect(); // it goes on by itself
    return o.live ? `https://${sb.getHost(6080)}/vnc.html?autoconnect=1&resize=scale&password=${vnc}` : null;
  } catch (e) {
    await sb.kill().catch(() => {});
    throw e;
  }
}

/** A box's program ended, so the box can go (src/start.sh). `box` is a secret only that box was given. */
export const close = action({
  args: { box: v.string() },
  handler: async (_ctx, { box }) => {
    if (!/^[0-9a-f]{32}$/.test(box)) return;
    for (const { sandboxId, metadata } of await Sandbox.list({ query: { metadata: { box } } }).nextItems())
      if (metadata.box === box) await Sandbox.kill(sandboxId);
  },
});

/** The ChatGPT token was renewed (chatgpt.ts): give it to the boxes using the old one, leaving what else each may reach as it is. */
export const renewed = internalAction({
  args: {},
  handler: async (ctx) => {
    const { base, key, chatgpt } = await inference(ctx);
    if (!chatgpt) return;
    for (const list = Sandbox.list({ query: { metadata: { model: "chatgpt" }, state: ["running"] } }); list.hasNext;)
      for (const { sandboxId, metadata } of await list.nextItems()) {
        if (!metadata.box) continue;
        try {
          const { network } = await Sandbox.getInfo(sandboxId);
          if (!network?.allowOut || !network.denyOut) throw new Error("E2B does not say what it may reach"); // left out, a limit would be lifted
          await Sandbox.updateNetwork(sandboxId, { allowOut: network.allowOut, denyOut: network.denyOut, rules: adding(new URL(base).hostname, key) });
        } catch (e) { console.error(`box ${sandboxId} keeps the old token: ${e}`); } // most likely it just closed
      }
  },
});

/** A claimed run's box. If it cannot start, the run fails, by the core. */
export const run = internalAction({
  args: { id: v.id("runs"), secret: v.string(), version: v.string(), applicant: v.boolean() },
  handler: async (ctx, { version, applicant, ...run }) => {
    try {
      let only: string[] | undefined;
      if (applicant) {
        const reach = await ctx.runQuery(api.shared.runs.reach, run);
        const seen: { url: string }[] = reach.requests ? (await (await fetch(reach.requests)).json()).seen : [];
        only = [new URL(process.env.CONVEX_CLOUD_URL!).hostname, ...reachable(reach.url, seen.map((r) => r.url))];
      }
      const liveUrl = await start(ctx, "runner", version, { RUN_ID: run.id, RUN_SECRET: run.secret }, { only, live: applicant });
      if (liveUrl) await ctx.runMutation(api.shared.runs.setLive, { ...run, liveUrl });
    } catch (e) {
      await ctx.runMutation(api.shared.runs.finish, { ...run, coreError: `launch failed: ${e}` });
    }
  },
});

/** A research session's box. It holds the session's token, for the core (improve/researcher.ts), and nothing else. */
export const session = internalAction({
  args: { id: v.id("research"), secret: v.string(), version: v.string() },
  handler: async (ctx, { version, ...session }) => {
    try {
      // A session with no model would hold its box until its time ran out, so ask first.
      const { base, key } = await inference(ctx), limit = await probe(base, (await researchConfig(version)).model, { authorization: `Bearer ${key}` });
      if (limit) { await ctx.runMutation(internal.improve.research.notStarted, { id: session.id, limit }); return; }
      await ctx.runMutation(internal.shared.quota.works, {});
      await start(ctx, "session", version, { SESSION_ID: session.id, SESSION_SECRET: session.secret, CORE_URL: `${process.env.CONVEX_SITE_URL}/research`, BOT: await researcherName(),
        REPO_URL: process.env.REPO_URL ?? `https://github.com/${REPO}.git` });
    } catch (e) {
      await ctx.runMutation(api.improve.research.finish, { ...session, outcome: `launch failed: ${e}` });
    }
  },
});
