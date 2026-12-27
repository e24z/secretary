"use node";
// Starts a box: one sandbox for one survey, fill or research session, on Modal (BOXES=modal, what a new copy uses) or on E2B. The image is this
// repository (Dockerfile, built by `npm run image`, named by SECRETARY_IMAGE): the system, the dependencies and the fixed part.
// All that is added is workspace/ at the version it runs, from GitHub. When its program ends, the box asks to be closed (`close`).
//
// What a box may reach is theirs to enforce, and this is the whole of it, the same on both:
//   the model    with an API key, it is added to each request on its way out, so it is not in the box. A ChatGPT plan's token opens
//                more than the model, and ends while boxes run, so there a small program of root's asks for it (`model`) and passes on
//                model calls alone (src/relay.ts). The researcher's code, which is another user, can use the model and not see the token;
//   a survey, a fill with invented data, a research session: any website, as no one's data is there;
//   an applicant's fill: Secretary's records, the form's own site, and the hosts the form's survey reached. The survey ran
//                with no one's data, so those are the ones the page needs. This does not stop code sending answers through
//                a host the page itself uses, or, on E2B, hiding them in the names it looks up: Google's name server stays open there.
// What can reach a box: its live view, if it has one, and nothing else. Chrome's own port stays inside.
import { randomBytes } from "node:crypto";
import { Sandbox } from "e2b";
import { ModalClient, OutboundPolicy, OutboundRoute } from "modal";
import { v } from "convex/values";
import { action, internalAction, type ActionCtx } from "./functions";
import { inference } from "./codex";
import { probe, type Window } from "./limit";
import { api, internal } from "../_generated/api";
import { REPO, researchConfig, researcherName, tarball } from "./repo";
import { onModal } from "./prices";
import { reachable } from "./reach";

const LIFE_MS = 60 * 60_000; // the longest E2B's free plan lets one run; a box that never asks to be closed ends then
const CERTIFICATES = "/etc/ssl/certs/ca-certificates.crt"; // where E2B puts its own, so that it can add the key

/** What a box is given. `only`: the domains it may reach; without it, any. `live`: it has a live view. `headers`: what the host of the model is to be sent, if that is added outside. */
interface Box { box: string; workspace: Uint8Array; env: Record<string, string>; host: string; headers?: Record<string, string>; only?: string[]; live: boolean }
/** `start` returns where port 6080 can be reached, if the box is live. `find` gives a running box by its secret. */
interface Boxes { start: (b: Box) => Promise<string | null>; find: (box: string) => Promise<{ close: () => Promise<unknown> } | null> }

const e2b: Boxes = { // signs in with E2B_API_KEY
  async start({ box, workspace, env, host, headers, only, live }) {
    const sb = await Sandbox.create(process.env.SECRETARY_IMAGE!, {
      timeoutMs: LIFE_MS, metadata: { box },
      network: {
        allowOut: only ? [host, ...only] : ["*"], denyOut: ({ allTraffic }) => [allTraffic],
        ...(headers ? { rules: { [host]: [{ transform: { headers } }] } } : {}),
        allowPublicTraffic: live, exposeLocalhostPorts: false,
      },
    });
    try {
      await sb.files.write("/tmp/version.tgz", new Blob([new Uint8Array(workspace)]));
      await sb.commands.run("tar -xzf /tmp/version.tgz -C /app --strip-components=1 --wildcards '*/workspace'", { user: "root" });
      const running = await sb.commands.run("exec bash /app/src/start.sh", { user: "root", background: true, timeoutMs: 0, envs: { ...env,
        NODE_EXTRA_CA_CERTS: CERTIFICATES, SSL_CERT_FILE: CERTIFICATES, CURL_CA_BUNDLE: CERTIFICATES, REQUESTS_CA_BUNDLE: CERTIFICATES } });
      await running.disconnect(); // it goes on by itself
      return live ? `https://${sb.getHost(6080)}` : null;
    } catch (e) {
      await sb.kill().catch(() => {});
      throw e;
    }
  },
  async find(box) {
    const found = (await Sandbox.list({ query: { metadata: { box }, state: ["running"] } }).nextItems()).find((s) => s.metadata.box === box);
    return found ? { close: () => Sandbox.kill(found.sandboxId) } : null;
  },
};

const APP = "secretary";
/** Headers as a secret in Modal, the form its outbound rules take. Written at every start, so the deployment's settings stay the one place a
 * key is kept. (The library has no function for it, hence the call beneath it.) */
async function modelKey(modal: ModalClient, headers: Record<string, string>) {
  const name = "secretary-model-key", OVERWRITE = 3; // ObjectCreationType, which the library doesn't export
  const keys = Object.fromEntries(Object.entries(headers).map(([header, value], i) => [`HEADER_${i}`, { header, value }]));
  await modal.cpClient.secretGetOrCreate({ deploymentName: name, environmentName: modal.profile.environment ?? "", objectCreationType: OVERWRITE,
    envDict: Object.fromEntries(Object.entries(keys).map(([k, { value }]) => [k, value])) });
  return { secret: await modal.secrets.fromName(name, { requiredKeys: Object.keys(keys) }), headers: Object.fromEntries(Object.entries(keys).map(([k, { header }]) => [header, `$${k}`])) };
}
const modal: Boxes = { // signs in with MODAL_TOKEN_ID and MODAL_TOKEN_SECRET
  async start({ box, workspace, env, host, headers, only, live }) {
    const modal = new ModalClient();
    const model = headers ? [OutboundRoute.https({ domains: [host], headerReplacements: [await modelKey(modal, headers)] })] : only ? [OutboundRoute.tls({ domains: [host] })] : [];
    const rest = only ? [OutboundRoute.tls({ domains: only }), OutboundRoute.any().block()] : [OutboundRoute.any()];
    const sb = await modal.sandboxes.create(await modal.apps.fromName(APP, { createIfMissing: true }), await modal.images.fromName(process.env.SECRETARY_IMAGE!), {
      command: ["bash", "-c", "until [ -d /app/workspace ]; do sleep 0.2; done; exec bash /app/src/start.sh"], env, tags: { box },
      outboundPolicy: new OutboundPolicy({ allowTlsDecryption: !!headers, routes: [...model, ...rest] }),
      encryptedPorts: live ? [6080] : [],
      cpu: 1, cpuLimit: 1, memoryMiB: 4096, timeoutMs: LIFE_MS, // one of Modal's cores is two of E2B's
    });
    try {
      await sb.filesystem.writeBytes(workspace, "/tmp/version.tgz");
      const p = await sb.exec(["bash", "-c", "mkdir /tmp/version && tar -xzf /tmp/version.tgz -C /tmp/version --strip-components=1 --wildcards '*/workspace' && mv /tmp/version/workspace /app/workspace"]); // it appears whole
      const [code, err] = await Promise.all([p.wait(), p.stderr.readText()]);
      if (code !== 0) throw new Error(`adding workspace/: exit ${code}: ${err.slice(-500)}`);
      return live ? (await sb.tunnels(120_000))[6080].url : null;
    } catch (e) {
      await sb.terminate().catch(() => {});
      throw e;
    }
  },
  async find(box) {
    const modal = new ModalClient(), { appId } = await modal.apps.fromName(APP);
    for await (const sb of modal.sandboxes.list({ appId, tags: { box } })) return { close: () => sb.terminate() }; // it lists only what runs
    return null;
  },
};
const boxes = () => onModal() ? modal : e2b;

/** Start `program` (src/<program>.ts) in a box. Returns the address of its live view, if it is to have one. */
async function start(ctx: ActionCtx, program: "runner" | "session", version: string, env: Record<string, string>, o: { only?: string[]; live?: boolean } = {}): Promise<string | null> {
  const { base: model, headers, until } = await inference(ctx), vnc = o.live ? randomBytes(6).toString("hex") : "", box = randomBytes(16).toString("hex");
  const at = await boxes().start({ box, workspace: await tarball(version), host: new URL(model).hostname, ...(until ? {} : { headers }), only: o.only, live: !!o.live,
    env: { ...env, BOX: box, PROGRAM: program, CONVEX_URL: process.env.CONVEX_CLOUD_URL!, INFERENCE_BASE_URL: model, RELAY: until ? randomBytes(16).toString("hex") : "", VNC_PASSWORD: vnc } });
  return at && `${at}/vnc.html?autoconnect=1&resize=scale&password=${vnc}`;
}

const SECRET = /^[0-9a-f]{32}$/;
/** A box's program ended, so the box can go (src/start.sh). `box` is a secret only that box was given. */
export const close = action({
  args: { box: v.string() },
  handler: async (_ctx, { box }) => {
    if (SECRET.test(box)) await (await boxes().find(box))?.close();
  },
});

/** For a box's relay (src/relay.ts): how to call the model on the owner's ChatGPT plan just now. Again `box`, which only it was given. */
export const model = action({
  args: { box: v.string() },
  handler: async (ctx, { box }): Promise<{ base: string; headers: Record<string, string>; until: number } | null> => {
    if (!SECRET.test(box) || !await boxes().find(box)) return null;
    const { until, ...how } = await inference(ctx);
    return until ? { ...how, until } : null;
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
      const { base, headers } = await inference(ctx);
      let windows: Window[] | undefined;
      const limit = await probe(base, (await researchConfig(version)).model, headers, (w) => { windows = w; });
      if (windows) await ctx.runMutation(internal.shared.quota.save, { at: Date.now(), windows, session: session.id });
      if (limit) { await ctx.runMutation(internal.improve.research.notStarted, { id: session.id, limit }); return; }
      await ctx.runMutation(internal.shared.quota.works, {});
      await start(ctx, "session", version, { SESSION_ID: session.id, SESSION_SECRET: session.secret, CORE_URL: `${process.env.CONVEX_SITE_URL}/research`, BOT: await researcherName(),
        REPO_URL: process.env.REPO_URL ?? `https://github.com/${REPO}.git` });
    } catch (e) {
      await ctx.runMutation(api.improve.research.finish, { ...session, outcome: `launch failed: ${e}` });
    }
  },
});
