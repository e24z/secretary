"use node";
// Starts a box: one Modal sandbox for one survey, fill or research session. The image is this repository
// (Dockerfile, published by `npm run image`, named by SECRETARY_IMAGE): the system, the dependencies and the fixed part.
// All that is added is workspace/ at the version it runs, from GitHub. The box ends when its program does.
//
// What a box may reach is Modal's to enforce, and this is the whole of it:
//   the model    Modal adds the key to each request on its way out (modelKey below), so no key is in it;
//   a survey, a fill with invented data, a research session: anywhere, as no one's data is there;
//   an applicant's fill: Secretary's records, the form's own site, and the hosts the form's survey reached. The survey ran
//                with no one's data, so those are the ones the page needs. This does not stop code sending answers through
//                a host the page itself uses.
import { randomBytes } from "node:crypto";
import { ModalClient, OutboundPolicy, OutboundRoute } from "modal";
import { v } from "convex/values";
import { internalAction } from "./functions";
import { api } from "../_generated/api";
import { REPO, researcherName, tarball } from "./repo";
import { reachable } from "./reach";

const HOUR = 3_600_000;

/** The model's key as a secret in Modal, the only form its outbound rules take. Written at every start from INFERENCE_API_KEY,
 * so that setting stays the one place the key is kept. (The library has no function for it, hence the call beneath it.) */
async function modelKey(modal: ModalClient) {
  const name = "secretary-model-key", OVERWRITE = 3; // ObjectCreationType, which the library doesn't export
  await modal.cpClient.secretGetOrCreate({ deploymentName: name, environmentName: modal.profile.environment ?? "", objectCreationType: OVERWRITE,
    envDict: { INFERENCE_API_KEY: process.env.INFERENCE_API_KEY! } });
  return modal.secrets.fromName(name, { requiredKeys: ["INFERENCE_API_KEY"] });
}

/** Start `program` (src/<program>.ts) in a box. `only`: the domains it may reach; without it, any. `live`: with a live view, whose address is returned. */
async function start(program: "runner" | "session", version: string, env: Record<string, string>, o: { only?: string[]; live?: boolean } = {}): Promise<string | null> {
  const modal = new ModalClient(); // signs in with MODAL_TOKEN_ID and MODAL_TOKEN_SECRET
  const model = process.env.INFERENCE_BASE_URL!, vnc = o.live ? randomBytes(6).toString("hex") : "";
  const withKey = OutboundRoute.https({ domains: [new URL(model).hostname],
    headerReplacements: [{ secret: await modelKey(modal), headers: { Authorization: "Bearer $INFERENCE_API_KEY" } }] });
  const rest = o.only ? [OutboundRoute.tls({ domains: o.only }), OutboundRoute.any().block()] : [OutboundRoute.any()];
  const workspace = await tarball(version);
  const sb = await modal.sandboxes.create(await modal.apps.fromName("secretary", { createIfMissing: true }), await modal.images.fromName(process.env.SECRETARY_IMAGE!), {
    command: ["bash", "-c", "until [ -d /app/workspace ]; do sleep 0.2; done; exec bash /app/src/start.sh"],
    env: { ...env, PROGRAM: program, CONVEX_URL: process.env.CONVEX_CLOUD_URL!, INFERENCE_BASE_URL: model, VNC_PASSWORD: vnc },
    outboundPolicy: new OutboundPolicy({ allowTlsDecryption: true, routes: [withKey, ...rest] }),
    encryptedPorts: o.live ? [6080] : [],
    cpu: 2, memoryMiB: 4096, timeoutMs: 3 * HOUR,
  });
  try {
    await sb.filesystem.writeBytes(workspace, "/tmp/version.tgz");
    const p = await sb.exec(["bash", "-c", "mkdir /tmp/version && tar -xzf /tmp/version.tgz -C /tmp/version --strip-components=1 --wildcards '*/workspace' && mv /tmp/version/workspace /app/workspace"]); // it appears whole
    const [code, err] = await Promise.all([p.wait(), p.stderr.readText()]);
    if (code !== 0) throw new Error(`adding workspace/: exit ${code}: ${err.slice(-500)}`);
    if (!o.live) return null;
    return `${(await sb.tunnels(120_000))[6080].url}/vnc.html?autoconnect=1&resize=scale&password=${vnc}`;
  } catch (e) {
    await sb.terminate().catch(() => {});
    throw e;
  }
}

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
      const liveUrl = await start("runner", version, { RUN_ID: run.id, RUN_SECRET: run.secret }, { only, live: applicant });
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
      await start("session", version, { SESSION_ID: session.id, SESSION_SECRET: session.secret, CORE_URL: `${process.env.CONVEX_SITE_URL}/research`, BOT: await researcherName(),
        REPO_URL: process.env.REPO_URL ?? `https://github.com/${REPO}.git` });
    } catch (e) {
      await ctx.runMutation(api.improve.research.finish, { ...session, outcome: `launch failed: ${e}` });
    }
  },
});
