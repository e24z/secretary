/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import { advanceTime, register } from "@convex-dev/state-machines/test";
import { drawStateDiagram, listMissingDescriptions } from "@convex-dev/state-machines";
import { machines } from "../convex/apply/machines";
import schema from "../convex/schema";
import type { Id } from "../convex/_generated/dataModel";
import { questions } from "./fixtures/form";
import { systemOf } from "../convex/shared/forms";
import { start as startSession } from "../convex/improve/research";
import { examForms } from "../convex/improve/evaluations";
import { nameOf } from "../convex/shared/lib";
import { Secret } from "modal";

/** E2B, as far as boxes.ts goes: the boxes it was asked for. */
const e2b = vi.hoisted(() => ({ made: [] as any[] }));
vi.mock("e2b", () => ({ Sandbox: {
  create: async (_image: string, o: any) => { e2b.made.push(o); return { files: { write: async () => {} }, commands: { run: async (_c: string, r: any) => { if (r.envs) o.envs = r.envs; return { disconnect: async () => {} }; } }, getHost: () => "live.test", kill: async () => {} }; },
  list: ({ query }: any) => ({ nextItems: async () => e2b.made.flatMap((o, i) => o.metadata.box === query.metadata.box ? [{ sandboxId: String(i), metadata: o.metadata }] : []) }),
} }));

/** Modal, likewise. Its rules for what a box may reach are the library's own, which refuse what Modal would. */
const modal = vi.hoisted(() => ({ made: [] as any[], secrets: [] as any[] }));
vi.mock("modal", async (real) => ({ ...await real<typeof import("modal")>(), ModalClient: class {
  profile = {}; cpClient = { secretGetOrCreate: async (o: any) => { modal.secrets.push(o); } };
  apps = { fromName: async () => ({ appId: "app" }) }; images = { fromName: async (name: string) => ({ name }) };
  secrets = { fromName: async (name: string) => new Secret(`id-${name}`, name) };
  sandboxes = {
    create: async (_app: unknown, image: any, o: any) => { o.outboundPolicy._validate(); const box = { ...o, image: image.name, running: true }; modal.made.push(box);
      return { filesystem: { writeBytes: async () => {} }, exec: async () => ({ wait: async () => 0, stderr: { readText: async () => "" } }), tunnels: async () => ({ 6080: { url: "https://live.modal.test" } }), terminate: async () => { box.running = false; } }; },
    list: async function* ({ tags }: any) { for (const b of modal.made) if (b.running && b.tags.box === tags.box) yield { terminate: async () => { b.running = false; } }; },
  };
} }));

const modules = import.meta.glob("../convex/**/*.*s");
const result = (pass: 0 | 1, matched: number) => ({ pass, matched, outsideEdits: 0, brokenReaders: 0, unpreparedRequired: 0, unobservedControls: 0, statuses: {} });
type T = ReturnType<typeof convexTest>;

/** The applicant's agent, which asked to be told what happens. */
const agent = (t: T) => t.run(async (ctx) => {
  await ctx.db.insert("subscriptions", { id: "sub_agent", url: "https://agent.example.com/", secret: `whsec_${btoa("x".repeat(32))}`, until: Date.now() + 3_600_000 });
});
/** Everything the applicant's agent has been told, in order. */
const news = (t: T) => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.startsWith("apply/webhook"))
  .map((f) => JSON.parse(f.args[0].body).data as { application: string; what: string }).map((d) => ({ id: d.application, what: d.what })));
vi.mock("node:https", () => ({ request: (_url: URL, _options: object, done: (res: unknown) => void) => ({ on: () => {}, end: () => {
  const on: Record<string, () => void> = {}, res = { statusCode: 200, setEncoding: () => res, on: (name: string, f: () => void) => { on[name] = f; return res; } };
  done(res); on.end();
} }) }));

async function setup() {
  const t = convexTest(schema, modules);
  register(t);
  await t.mutation(internal.improve.lab.setBase, { sha: "v1" }); // main; candidates are other commits, e.g. "v2"
  await agent(t);
  return { t };
}

async function claim(t: T, id: Id<"runs">) {
  return t.run(async (ctx) => { await ctx.db.patch(id, { status: "running", claimedAt: Date.now() }); return { id, secret: (await ctx.db.get(id))!.secret }; });
}
const queued = (t: T) => t.run(async (ctx) => (await ctx.db.query("runs").collect()).filter((r: any) => r.status === "queued").map((r) => ({ id: r._id, kind: r.kind })));
/** Start a session if there is room and an incident ready; it has no box here. */
const start = (t: T, max = 1) => t.run((ctx) => startSession(ctx as any, max));
/** A session that only listens. */
const anySession = (t: T) => t.run((ctx) => ctx.db.insert("research", { status: "running", heartbeat: 0, costUsd: 0, tokens: { input: 0, cached: 0, output: 0 } }));
/** Start one, and have it claim an incident. */
async function startOn(t: T, incident: string, max = 1) {
  const s = (await start(t, max))!;
  await t.mutation(internal.improve.research.claim, { id: s.id, incident, why: "it is urgent" });
  return s;
}
/** What a running session sees of itself. */
const seen = async (t: T, s: { id: Id<"research">; secret: string }) => (await t.query(internal.improve.research.byToken, { token: `${s.id}.${s.secret}` }))!;
async function runOne(t: T, kind: string) {
  const q = (await queued(t)).find((r: { kind: string }) => r.kind === kind)!;
  return claim(t, q.id);
}
/** Forms by hand, so a test chooses which are held out. */
async function form(t: T, url: string, holdout = false) {
  return t.run((ctx) => ctx.db.insert("forms", { url, system: systemOf(url), holdout }));
}

beforeEach(() => { vi.stubEnv("CONVEX_SITE_URL", "https://site.test"); });

describe("applicant flow", () => {
  it("tells the applicant's agent when their form was read, and when it could not be", async () => {
    const { t } = await setup();
    const app = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/7" });
    expect(await news(t)).toEqual([]);
    await t.mutation(api.shared.runs.finish, { ...await runOne(t, "survey"), observation: { questions } });
    expect(await news(t)).toEqual([{ id: app.id, what: "formRead" }]);
    const other = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/8" });
    await t.mutation(api.shared.runs.finish, { ...await runOne(t, "survey"), error: "no form found" });
    expect(await news(t)).toEqual([{ id: app.id, what: "formRead" }, { id: other.id, what: "formUnreadable" }]);
  });

  it("says what is really there, also for a form read as requiring nothing", async () => {
    const { t } = await setup();
    const { id } = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/9" });
    await t.mutation(api.shared.runs.finish, { ...await runOne(t, "survey"), observation: { questions: questions.map((q) => ({ ...q, required: false })) } });
    const status = async () => (await t.query(internal.apply.applicant.listApplications, {}))[0];
    expect((await status()).missing!.map((m) => m.key)).toEqual(["name", "cv"]);
    expect((await status()).next).toMatch(/^0 of 6 questions answered.*no CV yet.*requiring nothing/);
    // One answer does not make it ready.
    expect((await t.mutation(internal.apply.applicant.savePacket, { id, answers: { country: "Kenya" } })).stage).toBe("answering");
    expect((await status()).next).toMatch(/^1 of 6/);
  });

  it("says so when a CV is made for an application with no answers", async () => {
    const { t } = await setup();
    const { id } = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/9" });
    await t.mutation(api.shared.runs.finish, { ...await runOne(t, "survey"), observation: { questions } });
    const make = async () => t.mutation(internal.apply.applicant.keepDocument, { name: "CV – Acme", source: "# Ada", applicationId: id, storageId: await t.run((ctx) => ctx.storage.store(new Blob(["cv"]))) });
    const { documentId, note } = await make();
    expect(note).toMatch(/no answers saved/);
    const next = async () => (await t.query(internal.apply.applicant.listApplications, {}))[0].next;
    expect(await next()).toContain('"CV – Acme" is made, and not saved here yet');
    await t.mutation(internal.apply.applicant.savePacket, { id, answers: { name: "Ada" }, documents: { cv: documentId } });
    expect(await next()).toContain("a CV is saved");
    expect((await make()).note).toBeUndefined();
  });

  it("tracks, observes, refuses a bad packet, fills and reviews", async () => {
    const { t } = await setup();
    const app = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/1#apply" });
    expect(app).toMatchObject({ url: "https://jobs.example.com/acme/1", stage: "observing" });
    expect(await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/1" })).toMatchObject({ id: app.id }); // once per listing

    const survey = await runOne(t, "survey");
    const spec = await t.query(api.shared.runs.spec, survey);
    expect(spec).toMatchObject({ kind: "survey", url: "https://jobs.example.com/acme/1", version: "v1" });
    await t.mutation(api.shared.runs.finish, { ...survey, observation: { questions } });

    const qs = await t.query(internal.apply.applicant.questions, { id: app.id });
    expect(qs.stage).toBe("answering");
    expect(qs.questions![0]).toEqual({ key: "name", label: "Full name", kind: "text", required: true });

    const bad = await t.mutation(internal.apply.applicant.savePacket, { id: app.id, answers: { country: "Narnia" } }).catch((e) => e);
    expect(bad.data.errors).toEqual(['"country" (Country): "Narnia" is not one of the options: ["France","Kenya"]']);

    const { documentId, link } = await t.mutation(internal.apply.applicant.documentLink, { name: "cv.pdf" });
    expect(link).toMatch(/^https:\/\/site\.test\/upload\?t=/);
    const notYet = await t.mutation(internal.apply.applicant.savePacket, { id: app.id, answers: {}, documents: { cv: documentId } }).catch((e) => e);
    expect(notYet.data.errors[0]).toMatch(/has not been uploaded/);
    const form = new FormData();
    form.append("file", new Blob(["%PDF cv bytes"], { type: "application/pdf" }));
    const up = await t.fetch(`/upload?${new URL(link).searchParams}`, { method: "POST", body: form });
    expect(up.status).toBe(200);

    await t.mutation(internal.apply.applicant.saveProfile, { facts: { email: "ada@example.com" } });
    expect(await t.query(internal.apply.applicant.profile, {})).toEqual({ email: "ada@example.com" });

    // A partial packet is kept but not ready, and a browser is never opened for it.
    const partial = await t.mutation(internal.apply.applicant.savePacket, { id: app.id, answers: { country: "Kenya" } });
    expect(partial.stage).toBe("answering");
    expect(partial.missing.map((m: { key: string }) => m.key)).toContain("name");
    await expect(t.mutation(internal.apply.applicant.startFill, { id: app.id })).rejects.toThrow(/required questions are unanswered/);
    // Answers merge: the country saved before stays.
    const ready = await t.mutation(internal.apply.applicant.savePacket, { id: app.id, answers: { name: "Ada Lovelace", auth: "Yes" }, documents: { cv: documentId } });
    expect(ready).toMatchObject({ stage: "ready", missing: [] });
    expect(ready.notes?.[0]).toMatch(/the applicant's own CV.*make this role's CV/u);
    // An applicant who chose their own CV as it is hears no such note.
    expect(await t.query(internal.apply.applicant.settings, {})).toEqual({ tailor: null, agents: null, keep: null, keepWeek: null, github: false });
    await t.mutation(internal.apply.applicant.saveSettings, { tailor: false });
    expect((await t.mutation(internal.apply.applicant.savePacket, { id: app.id, answers: {}, documents: { cv: documentId } })).notes).toBeUndefined();
    expect((await t.mutation(internal.apply.applicant.startFill, { id: app.id })).stage).toBe("filling");

    const fill = await runOne(t, "fill");
    const fspec = await t.query(api.shared.runs.spec, fill);
    expect(fspec.packet).toMatchObject({ name: "Ada Lovelace", cv: { file: "cv.pdf", sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    expect(fspec.review).toBe(true);
    await t.mutation(api.shared.runs.setLive, { ...fill, liveUrl: "https://tunnel.test/vnc.html" });
    await t.mutation(api.shared.runs.finish, { ...fill, result: result(1, 1), handover: { unfilled: [] } });

    const review = await t.query(internal.apply.applicant.reviewLink, { id: app.id });
    expect(review.link).toMatch(/^https:\/\/site\.test\/review\?t=/);
    const page = await t.fetch(`/review?${new URL(review.link!).searchParams}`);
    const html = await page.text();
    expect(html).toContain("https://tunnel.test/vnc.html");
    expect(html).toMatch(/Files in this application.*cv\.pdf.*[0-9a-f]{12}/su); // which CV went in, by hash
    expect(await t.query(api.shared.runs.reviewOpen, fill)).toBe(true);
    await t.mutation(api.shared.runs.reviewClosed, fill);
    expect((await t.query(internal.apply.applicant.listApplications, {}))[0].stage).toBe("ready");

    // The researcher never sees an applicant's own fill: its recording and logs carry their answers.
    const seen = (await t.query(internal.improve.lab.view, {})).runs.map((r: { _id: string }) => r._id);
    expect(seen).toContain(survey.id);
    expect(seen).not.toContain(fill.id);
    await expect(t.query(internal.improve.lab.runFiles, { runId: fill.id })).rejects.toThrow(/no such run/);
    expect((await t.query(internal.improve.lab.events, { since: 0, session: await anySession(t) })).events.map((e: { text: string }) => e.text).join("\n")).not.toContain(fill.id);
  });
});

describe("an application's allowed moves", () => {
  async function at(state: { kind: "applied" | "filling" | "ready" | "closed" } | { kind: "review"; token: string; until: number }) {
    const { t } = await setup();
    const { id } = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/1" });
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), observation: { questions } });
    await t.run((ctx) => ctx.db.patch(id, { state }));
    return { t, id, stage: async () => (await t.query(internal.apply.applicant.listApplications, {}))[0].stage };
  }

  it("never fills a submitted application again, unless it was marked by mistake", async () => {
    const { t, id, stage } = await at({ kind: "applied" });
    await expect(t.mutation(internal.apply.applicant.savePacket, { id, answers: {} })).rejects.toThrow(/at stage applied/);
    await expect(t.mutation(internal.apply.applicant.observeAgain, { id })).rejects.toThrow(/FORM_KNOWN/);
    await expect(t.mutation(internal.apply.applicant.startFill, { id })).rejects.toThrow(/at stage applied/);
    await t.mutation(internal.apply.applicant.markApplied, { id });
    expect(await stage()).toBe("applied");
    await t.mutation(internal.apply.applicant.markApplied, { id, applied: false });
    expect(await stage()).toBe("answering");
  });

  it("does not read the form again, or take it as submitted, while a browser is filling it", async () => {
    const { t, id, stage } = await at({ kind: "filling" });
    await expect(t.mutation(internal.apply.applicant.observeAgain, { id })).rejects.toThrow();
    await expect(t.mutation(internal.apply.applicant.markApplied, { id })).rejects.toThrow();
    expect(await stage()).toBe("filling");
  });

  it("closes a review at its deadline even if its browser died, and an open page moves the deadline", async () => {
    vi.useFakeTimers();
    try {
      const { t, id, stage } = await at({ kind: "ready" });
      const runId = await t.run(async (ctx) => {
        const app = (await ctx.db.get(id))!;
        const runId = await ctx.db.insert("runs", { kind: "fill", applicationId: id, formId: app.formId, status: "running", claimedAt: Date.now(), secret: "s", version: "v1", holdout: false, files: [] });
        await ctx.db.patch(id, { state: { kind: "filling" }, runId });
        return runId;
      });
      await t.mutation(api.shared.runs.finish, { id: runId, secret: "s", result: result(1, 1), handover: { unfilled: [] } });
      const { link } = await t.query(internal.apply.applicant.reviewLink, { id });
      await advanceTime(t, 9 * 60_000);
      await t.fetch(`/review/ping${new URL(link!).search}`, { method: "POST" });
      await advanceTime(t, 90_000);
      expect(await stage()).toBe("review");
      await advanceTime(t, 60_000);
      expect(await stage()).toBe("ready");
      await t.mutation(api.shared.runs.reviewClosed, { id: runId, secret: "s" }); // the browser reports late: nothing to do
      expect(await stage()).toBe("ready");
    } finally { vi.useRealTimers(); }
  });

  it("explains every state and move", () => {
    expect(listMissingDescriptions(machines.manifests)).toEqual([]);
    expect(drawStateDiagram(machines.manifests[0])).toContain("review --> applied");
  });
});

describe("applicant fill recovery", () => {
  async function filling(url = "https://jobs.example.com/acme/1") {
    const { t } = await setup();
    const { app, run } = await t.run(async (ctx) => {
      const formId = await ctx.db.insert("forms", { url, system: "example", holdout: false });
      const app = await ctx.db.insert("applications", { formId, url, state: { kind: "filling" } });
      const run = await ctx.db.insert("runs", { kind: "fill", applicationId: app, formId, status: "queued", secret: "secret", version: "v1", holdout: false, files: [] });
      await ctx.db.patch(app, { runId: run });
      return { app, run };
    });
    return { t, app, fill: await claim(t, run) };
  }

  it("keeps the incomplete review alive and wakes research with only fixed safe facts", async () => {
    const { t, app, fill } = await filling();
    await t.mutation(api.shared.runs.setLive, { ...fill, liveUrl: "https://tunnel.test/vnc.html" });
    await t.mutation(api.shared.runs.finish, { ...fill, result: { ...result(1, 1), unpreparedRequired: 1 }, handover: { unfilled: [{ key: "private", reason: "PRIVATE PACKET ANSWER" }] } });
    const review = await t.query(internal.apply.applicant.reviewLink, { id: app });
    expect(review).toMatchObject({ stage: "review", checker: { complete: false, unpreparedRequired: 1 } });
    expect(await t.query(api.shared.runs.reviewOpen, fill)).toBe(true);
    const html = await (await t.fetch(new URL(review.link!).pathname + new URL(review.link!).search)).text();
    expect(html).toContain("could not verify complete and correct filling");
    const [incident] = await t.query(internal.improve.incidents.forIssues, {});
    expect(incident).toMatchObject({ kind: "fill", failures: 1 });
    const session = await startOn(t, incident.id);
    const safe = await seen(t, session);
    expect(safe).toMatchObject({ incident: incident.id, kind: "fill" });
    for (const value of [app, fill.id, "PRIVATE PACKET ANSWER", "tunnel.test"]) {
      expect(JSON.stringify([incident, safe])).not.toContain(value);
    }
    await t.mutation(internal.improve.lab.setBase, { sha: "v2" });
    expect(await queued(t)).toEqual([]);
    expect((await t.query(internal.improve.incidents.queue, {}))[0]).toMatchObject({ kind: "fill", status: "open" });
  });

  it("records hard failure, deduplicates on retry, and does not close on a successful survey", async () => {
    const { t, app, fill } = await filling();
    const privateError = "private answer or applicant token";
    await t.mutation(api.shared.runs.finish, { ...fill, error: privateError, closed: privateError });
    expect(await t.run(async (ctx) => (await ctx.db.query("forms").first())?.closed ?? null)).toBeNull();
    expect(await news(t)).toEqual([{ id: app, what: "fillFailed" }]);
    const [incident] = await t.query(internal.improve.incidents.queue, {});
    expect(incident).toMatchObject({ kind: "fill", waiting: true, failures: 1 });
    expect(JSON.stringify(incident)).not.toContain(privateError);
    expect(await queued(t)).toEqual([]);

    const next = await t.run(async (ctx) => {
      const first = (await ctx.db.get(fill.id))!;
      const id = await ctx.db.insert("runs", { kind: "fill", applicationId: app, formId: first.formId, status: "queued", secret: "secret", version: "v1", holdout: false, files: [] });
      await ctx.db.patch(app, { state: { kind: "filling" }, runId: id });
      return id;
    });
    await t.mutation(api.shared.runs.finish, { ...(await claim(t, next)), error: privateError });
    expect((await t.query(internal.improve.incidents.queue, {}))[0]).toMatchObject({ id: incident.id, failures: 2 });
    // A survey on the same form still serves applicants independently and cannot close the fill incident.
    await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/1" });
    const survey = await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v1", secret: "s", holdout: false, formId: incident.formId, files: [] }));
    await t.mutation(api.shared.runs.finish, { ...(await claim(t, survey)), observation: { questions } });
    expect((await t.query(internal.improve.incidents.queue, {}))[0]).toMatchObject({ id: incident.id, status: "open" });
  });

  it("fails abandoned fills instead of requeuing an applicant browser and rejects private incident addresses", async () => {
    const { t, app, fill } = await filling();
    await t.run((ctx) => ctx.db.patch(fill.id, { claimedAt: 0 }));
    await t.mutation(internal.shared.runs.expire, {});
    expect(await t.run((ctx) => ctx.db.get(fill.id))).toMatchObject({ status: "failed" });
    expect(await queued(t)).toEqual([]);
    expect(await t.run((ctx) => ctx.db.get(app))).toMatchObject({ state: { kind: "ready" } });
    expect(await news(t)).toEqual([{ id: app, what: "fillFailed" }]);
    expect(await t.query(internal.improve.incidents.queue, {})).toMatchObject([{ kind: "fill" }]);
    const privateForm = await filling("https://jobs.example.com/acme/1?secret=PRIVATE_TOKEN");
    await privateForm.t.mutation(api.shared.runs.finish, { ...privateForm.fill, error: "PRIVATE_TOKEN" });
    expect(await privateForm.t.query(internal.improve.incidents.forIssues, {})).toEqual([]);
    const owner = await privateForm.t.query(internal.improve.lab.ownerStatus, {});
    expect(owner.reports.join()).not.toContain("PRIVATE_TOKEN");
  });

  it("requires a kept synthetic result before closing and offers an explicit retry", async () => {
    const { t, fill, app } = await filling();
    await t.mutation(api.shared.runs.finish, { ...fill, error: "failed" });
    const [incident] = await t.query(internal.improve.incidents.queue, {});
    const evaluationId = await t.run((ctx) => ctx.db.insert("evaluations", { candidate: "v2", current: "v1", note: "synthetic", repeats: 3,
      forms: [incident.formId], incidentId: incident.id, status: "done", verdict: { kept: false, reasons: [] } }));
    expect(await t.mutation(internal.improve.incidents.confirmFillFix, { evaluationId, base: "v1" })).toBe(false);
    await t.run((ctx) => ctx.db.patch(evaluationId, { verdict: { kept: true, reasons: [] } }));
    expect(await t.query(internal.improve.incidents.keptFillFixes, {})).toEqual([{ evaluationId, candidate: "v2" }]);
    expect(await start(t)).toBeNull(); // wait for an owner merge
    expect(await t.mutation(internal.improve.incidents.confirmFillFix, { evaluationId, base: "v2" })).toBe(false);
    await t.mutation(internal.improve.lab.setBase, { sha: "v2" });
    expect(await t.mutation(internal.improve.incidents.confirmFillFix, { evaluationId, base: "v2" })).toBe(true);
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await queued(t)).toEqual([]);
    expect(await news(t)).toEqual([{ id: app, what: "fillFailed" }, { id: app, what: "fillFixed" }]);
  });

  it("accepts a deterministic long public SmartRecruiters posting path", async () => {
    const { t, fill } = await filling("https://jobs.smartrecruiters.com/BoschGroup/744000165047429-undergraduate-placement-year-2027-product-reliability-intern");
    await t.mutation(api.shared.runs.finish, { ...fill, error: "failed" });
    expect(await t.query(internal.improve.incidents.queue, {})).toMatchObject([{ kind: "fill" }]);
  });

  it("does not reveal a failed held-out background survey", async () => {
    const { t } = await setup();
    const held = await form(t, "https://jobs.example.com/held-out", true);
    const run = await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v1", secret: "s", holdout: true, formId: held, files: [] }));
    await t.mutation(api.shared.runs.finish, { ...(await claim(t, run)), error: "no form" });
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await t.run((ctx) => ctx.db.get(held))).toMatchObject({ holdout: true });
  });
});

describe("the test fill", () => {
  const url = "https://jobs.example.com/acme/50";
  beforeEach(() => { vi.stubEnv("RESEARCHER_APP_KEY", "key"); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const asked = (t: T) => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("forTestFill")).map((f) => f.args[0] as { observationId: Id<"observations"> }));
  /** The invented answers are made, as testdata.ts does with a model. */
  const answered = async (t: T, { observationId }: { observationId: Id<"observations"> }) => {
    const need = await t.query(internal.improve.testfill.needs, { observationId });
    if (!need) return;
    const testPacketId = await t.mutation(internal.improve.lab.saveTestPacket, { formId: need.formId, schema: "s", answers: {}, files: {} });
    await t.mutation(internal.improve.testfill.queue, { observationId, testPacketId });
  };
  async function read(holdout = false) {
    const { t } = await setup();
    await form(t, url, holdout);
    const app = await t.mutation(internal.apply.applicant.track, { url });
    await t.mutation(api.shared.runs.finish, { ...await runOne(t, "survey"), observation: { questions } });
    return { t, app };
  }
  const listed = async (t: T) => (await t.query(internal.apply.applicant.listApplications, {}))[0];

  it("follows a reading at once, without keeping the applicant waiting, and once for each reading", async () => {
    const { t, app } = await read();
    expect(await news(t)).toEqual([{ id: app.id, what: "formRead" }]);
    const [one, ...more] = await asked(t);
    expect(more).toEqual([]);
    await answered(t, one);
    await answered(t, one);
    expect(await queued(t)).toMatchObject([{ kind: "fill" }]);
    expect(await listed(t)).toMatchObject({ stage: "answering", waitingFor: "applicant", testFill: expect.stringMatching(/being tried/), missing: expect.arrayContaining([expect.objectContaining({ label: expect.any(String) })]) });
    const fill = await runOne(t, "fill");
    expect(await t.query(api.shared.runs.spec, fill)).toMatchObject({ kind: "fill", review: false, packet: {} });
    await t.mutation(api.shared.runs.finish, { ...fill, result: result(1, 1) });
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await listed(t)).toMatchObject({ testFill: "worked" });
    expect(await news(t)).toHaveLength(1); // nothing to tell
  });

  it("that goes wrong opens an incident a researcher can look into, tells the applicant's agent, and says when it is fixed", async () => {
    const { t, app } = await read();
    await answered(t, (await asked(t))[0]);
    const fill = await runOne(t, "fill");
    await t.mutation(api.shared.runs.finish, { ...fill, result: result(0, 0.5) });
    const [inc] = await t.query(internal.improve.incidents.queue, {});
    expect(inc).toMatchObject({ kind: "fill", waiting: true, failures: 1, problem: expect.stringContaining(fill.id) });
    expect((await t.query(internal.improve.lab.view, {})).runs.map((r) => r._id)).toContain(fill.id);
    expect(await t.query(internal.improve.incidents.forIssues, {})).toMatchObject([{ private: true }]);
    expect((await news(t)).map((n) => n.what)).toEqual(["formRead", "testFillFailed"]);
    expect(await listed(t)).toMatchObject({ testFill: expect.stringMatching(/^failed/) });
    expect(await t.query(internal.improve.research.repairs, {})).toMatchObject({ open: [{ form: url, broke: "filling the form", now: "waiting for an agent" }], agents: { working: 0, mostAtOnce: 3 } });
    const session = await startOn(t, inc.id);
    await t.mutation(internal.improve.lab.say, { session: session.id, text: "the city list opens late" });
    expect((await t.query(internal.improve.research.repairs, {})).open).toMatchObject([{ now: `${nameOf(session.id)} is working on it`, agent: { lastSaid: "the city list opens late" } }]);
    const evaluationId = await t.run((ctx) => ctx.db.insert("evaluations", { candidate: "v2", current: "v1", note: "", repeats: 3, forms: [inc.formId], incidentId: inc.id, status: "done", verdict: { kept: true, reasons: [] } }));
    await t.mutation(internal.improve.lab.setBase, { sha: "v2" });
    expect(await t.mutation(internal.improve.incidents.confirmFillFix, { evaluationId, base: "v2" })).toBe(true);
    expect((await news(t)).at(-1)).toEqual({ id: app.id, what: "fillFixed" });
    expect((await t.query(internal.improve.research.repairs, {}))).toMatchObject({ open: [], closedThisWeek: [{ form: url }] });
  });

  it("takes a form out of the held-out set when it fails, and leaves it there when it works", async () => {
    for (const pass of [0, 1] as const) {
      const { t } = await read(true);
      await answered(t, (await asked(t))[0]);
      await t.mutation(api.shared.runs.finish, { ...await runOne(t, "fill"), result: result(pass, pass) });
      expect(await t.run(async (ctx) => (await ctx.db.query("forms").first())!.holdout)).toBe(pass === 1);
    }
  });

  it("leaves the core's own failure to the owner", async () => {
    const { t } = await read();
    await answered(t, (await asked(t))[0]);
    await t.mutation(api.shared.runs.finish, { ...await runOne(t, "fill"), coreError: "no browser" });
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect((await t.query(internal.improve.lab.ownerStatus, {})).reports.join()).toMatch(/no browser/);
  });

  it("happens only for a form the applicant is applying on, while research is on", async () => {
    const { t } = await setup();
    const formId = await form(t, url);
    const survey = async () => t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v1", secret: "s", holdout: false, formId, files: [] }));
    await t.mutation(api.shared.runs.finish, { ...(await claim(t, await survey())), observation: { questions } });
    expect(await asked(t)).toEqual([]);
    await t.mutation(internal.apply.applicant.track, { url }); // already read, so it is tried now
    expect(await asked(t)).toHaveLength(1);
    await t.mutation(internal.apply.applicant.saveSettings, { agents: 0 });
    await t.mutation(api.shared.runs.finish, { ...(await claim(t, await survey())), observation: { questions } });
    expect(await asked(t)).toHaveLength(1);
  });
});

describe("incidents: a form the current version cannot read", () => {
  const url = "https://jobs.example.com/acme/9";
  async function waiting() {
    const { t } = await setup();
    return { t, a: await t.mutation(internal.apply.applicant.track, { url }) };
  }
const queuedSurveys = async (t: T) => (await queued(t)).filter((r: { kind: string }) => r.kind === "survey").length;

  it("opens on a failed survey and tells the applicant once; asking again does not pay for another survey", async () => {
    const { t, a } = await waiting();
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "the observation breaks the contract: location_city: needs options" });
    const [inc] = await t.query(internal.improve.incidents.queue, {});
    expect(inc).toMatchObject({ url, status: "open", waiting: true, failures: 1, version: "v1" });
    expect(await news(t)).toEqual([{ id: a.id, what: "formUnreadable" }]);

    expect(await t.mutation(internal.apply.applicant.observeAgain, { id: a.id })).toMatch(/researchers to fix/);
    expect(await queuedSurveys(t)).toBe(0);
  });

  it("says at once what practice already found of a form: that it was read, or that it cannot be yet", async () => {
    const { t } = await setup();
    const practised = async (address: string, found: object) => {
      const formId = await form(t, address);
      const run = await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v1", secret: "s", holdout: false, formId, files: [] }));
      await t.mutation(api.shared.runs.finish, { ...(await claim(t, run)), ...found });
      return t.mutation(internal.apply.applicant.track, { url: address });
    };
    expect(await practised("https://jobs.example.com/acme/11", { observation: { questions } })).toMatchObject({ stage: "answering", note: expect.stringMatching(/already read/) });
    expect(await practised("https://jobs.example.com/acme/12", { error: "no form found" })).toMatchObject({ stage: "observing", note: expect.stringMatching(/researchers to fix/) });
    expect(await queuedSurveys(t)).toBe(0);
  });

  it("is read again once when the current version changes; a read tells the applicant and closes it", async () => {
    const { t, a } = await waiting();
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no form found" });

    await t.mutation(internal.improve.lab.setBase, { sha: "v2" });
    await t.mutation(internal.improve.lab.setBase, { sha: "v2" }); // the same version twice: one survey
    expect(await queuedSurveys(t)).toBe(1);
    expect((await t.query(internal.improve.incidents.queue, {}))[0].status).toBe("rereading");

    const r = await runOne(t, "survey");
    await t.mutation(api.shared.runs.finish, { ...r, observation: { questions } });
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await news(t)).toEqual([{ id: a.id, what: "formUnreadable" }, { id: a.id, what: "formRead" }]);
  });

  it("goes to be fixed when the address only adds Greenhouse's public job number; any other parameter keeps it private", async () => {
    for (const [query, open] of [["?gh_jid=8921970002", 1], ["?gh_jid=8921970002&token=x", 0]] as const) {
      const { t } = await setup();
      await t.mutation(internal.apply.applicant.track, { url: url + query });
      await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no form found" });
      expect(await t.query(internal.improve.incidents.queue, {})).toHaveLength(open);
    }
  });

  it("stays open, and tells no one again, when the new version fails too", async () => {
    const { t, a } = await waiting();
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no form found" });
    await t.mutation(internal.improve.lab.setBase, { sha: "v2" });
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "still no form" });
    expect((await t.query(internal.improve.incidents.queue, {}))[0]).toMatchObject({ status: "open", failures: 2, version: "v2", problem: "still no form" });
    expect(await news(t)).toEqual([{ id: a.id, what: "formUnreadable" }]);
  });

  it("tries a survey the core broke once more before opening one, and reports the core's failure", async () => {
    const { t } = await waiting();
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), coreError: "Error: chrome crashed\n at x" });
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await queuedSurveys(t)).toBe(1);
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), coreError: "Error: chrome crashed\n at x" });
    expect((await t.query(internal.improve.incidents.queue, {}))[0].problem).toMatch(/reported to the owner/);
    expect((await t.query(internal.improve.lab.ownerStatus, {})).reports.join()).toMatch(/chrome crashed/);
  });

  it("closes when the listing has closed, and tells those waiting", async () => {
    const { t, a } = await waiting();
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no form found" });
    await t.mutation(internal.improve.lab.setBase, { sha: "v2" });
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), closed: "This job is no longer open." });
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await news(t)).toEqual([{ id: a.id, what: "formUnreadable" }, { id: a.id, what: "listingClosed" }]);
  });

  it("tells those already answering when the listing closes, and reads it again if they say it is open", async () => {
    const { t, a } = await waiting();
    const observation = async () => ({ ...(await runOne(t, "survey")), observation: { questions } });
    const stage = () => t.run(async (ctx) => (await ctx.db.get(a.id as any) as any).state.kind);
    await t.mutation(api.shared.runs.finish, await observation());
    expect(await stage()).toBe("answering");
    const formId = await t.run(async (ctx) => (await ctx.db.query("forms").first())!._id);
    await t.mutation(internal.improve.lab.closeForm, { formId, reason: "no longer open" });
    expect(await stage()).toBe("closed");
    expect(await news(t)).toEqual([{ id: a.id, what: "formRead" }, { id: a.id, what: "listingClosed" }]);
    await t.mutation(internal.apply.applicant.observeAgain, { id: a.id });
    expect(await stage()).toBe("observing");
    await t.mutation(api.shared.runs.finish, await observation());
    expect(await stage()).toBe("answering");
    expect(await t.run(async (ctx) => (await ctx.db.get(formId))!.closed ?? null)).toBeNull();
  });

  it("closes when a researcher finds the listing gone, and tells those waiting", async () => {
    const { t, a } = await waiting();
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no such host" });
    const [{ formId }] = await t.query(internal.improve.incidents.queue, {});
    await t.mutation(internal.improve.lab.closeForm, { formId, reason: "its site is gone" });
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await news(t)).toEqual([{ id: a.id, what: "formUnreadable" }, { id: a.id, what: "listingClosed" }]);
    await t.mutation(internal.improve.lab.setBase, { sha: "v2" });
    expect(await queuedSurveys(t)).toBe(0); // a new version does not read it again
  });

  it("orders the queue by what an application waits on, then age", async () => {
    const { t } = await setup();
    await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/20" });
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no form found" });
    const second = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/21" });
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no form found" });
    const order = async () => (await t.query(internal.improve.incidents.queue, {})).map((i: { url: string; waiting: boolean }) => [i.url.slice(-2), i.waiting]);
    expect(await order()).toEqual([["20", true], ["21", true]]);
    await t.run(async (ctx) => { for (const a of await ctx.db.query("applications").collect()) if (a._id !== second.id) await ctx.db.patch(a._id, { state: { kind: "applied" } }); });
    expect(await order()).toEqual([["21", true], ["20", false]]); // they applied by themselves: it can wait
  });

  it("is never opened by an evaluation's or a trial's survey", async () => {
    const { t } = await waiting(); // its own survey stays queued
    const formId = await t.run(async (ctx) => (await ctx.db.query("forms").first())!._id);
    const evaluationId = await t.run((ctx) => ctx.db.insert("evaluations", { candidate: "v2", current: "v1", note: "", repeats: 2, forms: [formId], status: "running" }));
    for (const extra of [{ trial: true }, { evaluationId, side: "candidate" as const, repeat: 0 }]) {
      const runId = await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v2", secret: "s", holdout: false, formId, files: [], ...extra }));
      await t.mutation(api.shared.runs.finish, { ...(await claim(t, runId)), error: "no form found" });
    }
    expect(await t.query(internal.improve.incidents.queue, {})).toEqual([]);
    expect(await news(t)).toEqual([]);
  });
});

describe("research sessions", () => {
  async function incidents() {
    const { t } = await setup();
    await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/30" });
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "no form found" });
    await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/31" });
    await t.mutation(api.shared.runs.finish, { ...(await runOne(t, "survey")), error: "location_city: needs options" });
    await t.run(async (ctx) => { for (const a of await ctx.db.query("applications").collect()) if (a.url.endsWith("/30")) await ctx.db.patch(a._id, { state: { kind: "applied" } }); }); // no one waits on it now
    const q = await t.query(internal.improve.incidents.queue, {});
    return { t, busy: q[0], quiet: q[1] };
  }

  it("choose from a board that says what is urgent and who has what, and never share an incident", async () => {
    const { t, busy, quiet } = await incidents();
    const board = () => t.query(internal.improve.research.board, {});
    const claim = (id: Id<"research">, incident: string) => t.mutation(internal.improve.research.claim, { id, incident, why: "it blocks others" });
    const a = (await start(t, 3))!, b = (await start(t, 3))!;
    expect(await start(t, 3)).toBeNull(); // two incidents, and two sessions choosing
    expect(await board()).toMatchObject([{ id: busy.id, urgent: true, free: true }, { id: quiet.id, urgent: false, free: true }]);
    expect(JSON.stringify(await board())).not.toMatch(/application|waiting/);
    expect(await seen(t, a)).toMatchObject({ incident: null });
    await claim(a.id, quiet.id); // its own choice, not the first
    await expect(claim(b.id, quiet.id)).rejects.toThrow(new RegExp(`${nameOf(a.id)} is working on it`));
    await expect(claim(a.id, busy.id)).rejects.toThrow(/a session works on one/);
    await claim(b.id, busy.id);
    await t.mutation(internal.improve.lab.say, { session: a.id, text: "the label is outside the frame" });
    expect((await board())[1]).toMatchObject({ free: false, why: `${nameOf(a.id)} is working on it`, lastSaid: "the label is outside the frame" });
    const heard = async (session: Id<"research">) => (await t.query(internal.improve.lab.events, { since: 0, session })).events.map((e) => e.text);
    expect(await heard(b.id)).toContain(`researcher ${nameOf(a.id)}: the label is outside the frame`);
    expect(await heard(a.id)).not.toContain(`researcher ${nameOf(a.id)}: the label is outside the frame`); // not its own
    await t.mutation(internal.improve.research.stop, { id: b.id, summary: "no luck" });
    expect((await board())[0]).toMatchObject({ free: false, why: expect.stringMatching(/^resting until/), earlier: ["stopped: no luck"] });
  });

  it("do nothing before claiming, and are not started again and again if they claim nothing", async () => {
    const { t } = await incidents();
    const s = (await start(t))!;
    const r = await t.fetch("/research/evaluate", { method: "POST", body: JSON.stringify({ pr: 1 }), headers: { authorization: `Bearer ${s.id}.${s.secret}` } });
    expect(await r.json()).toEqual({ error: "claim an incident first" });
    await t.mutation(internal.improve.research.stop, { id: s.id, summary: "nothing worth doing" });
    expect(await start(t)).toBeNull();
    await t.run((ctx) => ctx.db.patch(s.id, { endedAt: Date.now() - 3_600_000 }));
    expect(await start(t)).not.toBeNull();
  });

  it("keep the commit, model and effort they ran on, and put them with the cost", async () => {
    const { t, busy } = await incidents();
    const s = await startOn(t, busy.id), on = { version: "v1", model: "gpt-x", reasoning: "high" };
    await t.mutation(api.improve.research.runsOn, { ...s, ...on });
    await t.mutation(internal.improve.research.stop, { id: s.id, summary: "done" });
    expect((await t.query(internal.improve.lab.view, {})).sessions).toMatchObject([on]);
    expect(await t.run(async (ctx) => (await ctx.db.query("costs").collect()).filter((c) => c.trigger === "research"))).toMatchObject([{ what: "model", model: "gpt-x" }, { what: "box" }]);
  });

  it("run up to the limit, and give the researcher its incident's public facts", async () => {
    const { t, busy } = await incidents();
    const session = await startOn(t, busy.id);
    expect(await start(t)).toBeNull(); // the limit
    const s = await seen(t, session);
    expect(s).toMatchObject({ incident: busy.id, url: "https://jobs.example.com/acme/31", problem: "location_city: needs options", limitUsd: 5 });
    expect(JSON.stringify(s)).not.toMatch(/applications|waiting/);
    expect(await t.query(internal.improve.research.byToken, { token: `${session.id}.guess` })).toBeNull();
    await expect(t.mutation(api.improve.research.heartbeat, { id: session.id, secret: "guess" })).rejects.toThrow(/bad session secret/);
  });

  it("rest an incident after a session, longer each time, and end sessions that stop reporting or run out of time", async () => {
    const { t, busy, quiet } = await incidents();
    const tidy = () => t.mutation(internal.improve.research.tidy, {});
    const first = await startOn(t, busy.id);
    await t.mutation(internal.improve.research.spent, { id: first.id, costUsd: 1.25, tokens: { input: 10, cached: 0, output: 1 } });
    await t.mutation(internal.improve.research.stop, { id: first.id, summary: "tried a combobox reader" });
    expect(await t.mutation(api.improve.research.heartbeat, first)).toBe(false); // its box closes
    const second = (await start(t))!;
    await expect(t.mutation(internal.improve.research.claim, { id: second.id, incident: busy.id, why: "x" })).rejects.toThrow(/resting until/);
    await t.mutation(internal.improve.research.claim, { id: second.id, incident: quiet.id, why: "x" });
    await t.run(async (ctx) => ctx.db.patch(second.id, { heartbeat: Date.now() - 10 * 60_000 }));
    await tidy();
    expect(await seen(t, second)).toBeNull();
    expect(await start(t)).toBeNull(); // both rest now
    await t.run(async (ctx) => { for (const i of await ctx.db.query("incidents").collect()) await ctx.db.patch(i._id, { restUntil: Date.now() - 1 }); });
    await tidy(); // the rest is over
    const third = await startOn(t, busy.id);
    const s = await seen(t, third);
    expect(s.incident).toBe(busy.id);
    expect(s.earlierSessions).toMatchObject([{ id: first.id, costUsd: 1.25, outcome: "stopped: tried a combobox reader" }]);
    await t.run(async (ctx) => ctx.db.patch(third.id, { until: Date.now() - 1 }));
    await tidy();
    expect(await t.run((ctx) => ctx.db.get(third.id))).toMatchObject({ status: "ended", outcome: "time limit reached" });
  });

  it("end at their spending limit", async () => {
    const { t } = await incidents();
    const s = (await start(t))!;
    await t.mutation(internal.improve.research.spent, { id: s.id, costUsd: 5.01, tokens: { input: 1, cached: 0, output: 1 } });
    expect(await t.run((ctx) => ctx.db.get(s.id))).toMatchObject({ status: "ended", outcome: "spending limit ($5.00) reached", costUsd: 5.01 });
  });

  it("pause when the model's account is at a limit, without costing their incident a rest, and look again by themselves", async () => {
    vi.useFakeTimers(); // so that what is scheduled never runs
    try {
      const { t, busy } = await incidents();
      vi.stubEnv("SECRETARY_IMAGE", "secretary:test"); vi.stubEnv("RESEARCHER_APP_KEY", "key");
      const tidy = async () => { await t.mutation(internal.improve.research.tidy, {}); return t.run(async (ctx) => (await ctx.db.query("research").collect()).filter((s) => s.status === "running")); };
      const over = () => t.run(async (ctx) => { await ctx.db.patch((await ctx.db.query("pause").first())!._id, { until: Date.now() - 1 }); });
      const s = await startOn(t, busy.id);
      await t.mutation(api.improve.research.atLimit, { ...s, limit: { kind: "usage", resetsAt: Date.now() + 3_600_000 } }); // its box saw it
      expect(await t.run((ctx) => ctx.db.get(busy.id))).toMatchObject({ sessions: 0 });
      expect((await t.query(internal.improve.research.board, {}))[0]).toMatchObject({ id: busy.id, free: true });
      expect(await tidy()).toEqual([]);
      expect((await t.query(internal.improve.research.repairs, {})).agents.startByThemselves).toMatch(/^not now: the model's account has reached its usage limit/);
      await over();
      const looks = await tidy();
      expect(looks).toHaveLength(1); // one goes first
      await t.mutation(internal.improve.research.notStarted, { id: looks[0]._id, limit: { kind: "usage" } }); // still
      expect(await t.run((ctx) => ctx.db.get(looks[0]._id))).toBeNull();
      expect(await tidy()).toEqual([]);
      const wait = await t.run(async (ctx) => (await ctx.db.query("pause").first())!);
      expect([wait.tries, Math.round((wait.until - Date.now()) / 60_000)]).toEqual([2, 30]); // no end was given: longer each time
      await over();
      expect(await tidy()).toHaveLength(1);
      await t.mutation(internal.shared.quota.works, {});
      expect(await tidy()).toHaveLength(2);
    } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
  });

  it("stay within the day's limit, with their runs, while applicants' own runs go on", async () => {
    const { t, busy } = await incidents();
    const cost = (usd: number, trigger: "research" | "asked") => t.run((ctx) => ctx.db.insert("costs", { trigger, what: "model", usd }));
    await cost(50, "asked"); // what applicants use is not research
    await cost(7, "research");
    const s = (await start(t))!;
    expect((await seen(t, s)).limitUsd).toBeCloseTo(3, 1); // what is left of the day's $10
    await cost(2, "research"); // its trial
    await t.mutation(internal.improve.research.spent, { id: s.id, costUsd: 1.5, tokens: { input: 1, cached: 0, output: 1 } });
    expect(await t.run((ctx) => ctx.db.get(s.id))).toMatchObject({ status: "ended", outcome: "the day's spending limit reached", costUsd: 1.5 });
    expect(await start(t)).toBeNull();
    const run = { kind: "survey" as const, status: "queued" as const, version: "v1", secret: "s", holdout: false, formId: busy.formId, files: [] };
    const trial = await t.run((ctx) => ctx.db.insert("runs", { ...run, trial: true, why: "research" }));
    const own = await t.run((ctx) => ctx.db.insert("runs", { ...run, why: "asked" }));
    const status = (id: Id<"runs">) => t.run(async (ctx) => (await ctx.db.get(id))!.status);
    vi.stubEnv("SECRETARY_IMAGE", "secretary:test");
    await t.mutation(internal.shared.runs.launch, {});
    expect([await status(trial), await status(own)]).toEqual(["queued", "running"]);
    vi.stubEnv("RESEARCH_DAY_USD", "100");
    await t.mutation(internal.shared.runs.launch, {});
    expect(await status(trial)).toBe("running");
    vi.unstubAllEnvs();
  });

  it("reach the core with their token alone, which never shows a held-out run and stops working when they end", async () => {
    const { t } = await incidents();
    const held = await form(t, "https://jobs.example.com/acme/60", true);
    const hidden = await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "done", version: "v1", secret: "run-secret", holdout: true, formId: held, files: [] }));
    const s = (await start(t))!;
    const core = (path: string, body?: object, token = `${s.id}.${s.secret}`) =>
      t.fetch(`/research/${path}`, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { authorization: `Bearer ${token}` } });
    expect((await core("status", undefined, `${s.id}.guess`)).status).toBe(401);
    expect(await (await core("status")).json()).toMatchObject({ current: "v1", session: { id: s.id, spentUsd: 0 } });
    const runs = await (await core("data/runs.json")).text();
    expect(runs).not.toMatch(new RegExp(`${hidden}|${held}|secret`));
    expect((await core(`data/runs/${hidden}/`)).status).toBe(400);
    expect(await (await core("data")).json()).toMatchObject({ tables: expect.arrayContaining(["runs.json", "sessions.json"]) });
    await core("post", { text: "a combobox" });
    expect((await t.query(internal.improve.lab.view, {})).thread.at(-1)).toMatchObject({ author: `researcher ${nameOf(s.id)}`, text: "a combobox" });
    expect(await (await core("stop", { summary: "done" })).json()).toBe("stopped");
    expect((await core("status")).status).toBe(401);
  });

  it("evaluate a session's fix on the incident's form, with at least 3 repeats, and start no session while it runs", async () => {
    const { t, busy } = await incidents();
    const other = await form(t, "https://jobs.example.com/acme/40");
    const e = await t.mutation(internal.improve.evaluations.requestEvaluation, { candidate: "v2", note: "combobox", forms: [other], repeats: 2, incidentId: busy.id });
    const ev = (await t.run((ctx) => ctx.db.get(e)))!;
    expect(ev).toMatchObject({ forms: [busy.formId, other], repeats: 3, incidentId: busy.id });
    await t.run(async (ctx) => { for (const i of await ctx.db.query("incidents").collect()) if (i._id !== busy.id) await ctx.db.patch(i._id, { restUntil: Date.now() + 3_600_000 }); });
    expect(await start(t)).toBeNull();
  });

  it("put only public facts on the issue, not that anyone is applying there", async () => {
    const { t } = await incidents();
    const facts = await t.query(internal.improve.incidents.forIssues, {});
    expect(facts).toHaveLength(2);
    const apps = await t.run(async (ctx) => (await ctx.db.query("applications").collect()).map((a) => a._id));
    for (const id of apps) expect(JSON.stringify(facts)).not.toContain(id);
    expect(JSON.stringify(facts)).not.toMatch(/waiting/);
    expect(facts.map((f) => f.private)).toEqual([true, true]);
  });

  it("keep the applicant's forms off GitHub, from when the issue is opened, and refuse a comment that says where they are applying", async () => {
    const { t, busy } = await incidents();
    const facts = async () => (await t.query(internal.improve.incidents.forIssues, {})).find((f) => f.id === busy.id)!;
    expect(await facts()).toMatchObject({ private: true });
    await t.mutation(internal.improve.incidents.setIssue, { id: busy.id, issue: 1, private: false });
    expect(await facts()).toMatchObject({ private: false }); // already public: saying less now would point at it
    await t.mutation(internal.improve.incidents.setIssue, { id: busy.id, issue: 1, private: true });
    const s = await startOn(t, busy.id);
    expect(await seen(t, s)).toMatchObject({ private: true, url: busy.url });
    vi.stubGlobal("fetch", async () => Response.json({}));
    const r = await t.fetch("/research/issue/comment", { method: "POST", body: JSON.stringify({ text: "jobs.example.com needs a wait" }), headers: { authorization: `Bearer ${s.id}.${s.secret}` } })
      .finally(() => vi.unstubAllGlobals());
    expect(await r.json()).toMatchObject({ error: expect.stringMatching(/where they are applying/) });
  });

  it("read only the owner's and the app's comments, and evaluate only this repository's branches", async () => {
    const { t, busy } = await incidents();
    await t.mutation(internal.improve.incidents.setIssue, { id: busy.id, issue: 7, private: false });
    const s = await startOn(t, busy.id), headers = { authorization: `Bearer ${s.id}.${s.secret}` };
    const by = (login: string, more: object) => ({ user: { login }, body: login, ...more });
    vi.stubEnv("RESEARCHER_APP_ID", "12");
    vi.stubGlobal("fetch", async (url: string) => Response.json(
      url.includes("/comments") ? [by("owner", { author_association: "OWNER" }), by("app", { author_association: "NONE", performed_via_github_app: { id: 12 } }),
        by("other-app", { author_association: "NONE", performed_via_github_app: { id: 13 } }), by("stranger", { author_association: "CONTRIBUTOR" })]
        : url.includes("/pulls/") ? { state: "open", number: 3, base: { ref: "main", repo: { id: 1 } }, head: { sha: "abc", repo: { id: 2 } } } : { number: 7 }));
    try {
      const issue = await (await t.fetch("/research/issue", { headers })).json();
      expect(issue.comments.map((c: { author: string }) => c.author)).toEqual(["owner", "app"]);
      const r = await t.fetch("/research/evaluate", { method: "POST", headers, body: JSON.stringify({ pr: 3, forms: [], repeats: 2 }) });
      expect(await r.json()).toMatchObject({ error: expect.stringMatching(/someone else's copy/) });
    } finally { vi.unstubAllGlobals(); vi.stubEnv("RESEARCHER_APP_ID", ""); }
  });

  it("keep GitHub's issues in step: opened, reopened if someone else closes one, closed when resolved; and refuse a leak in a session's comment", async () => {
    const { t, busy } = await incidents();
    const issues: any[] = [], said: string[] = [];
    vi.stubEnv("GITHUB_TOKEN", "owner"); vi.stubEnv("SECRETARY_IMAGE", "secretary:test");
    vi.stubGlobal("fetch", async (url: string, o: RequestInit) => {
      const path = new URL(url).pathname.replace("/repos/owner/copy", ""), body = o.body && JSON.parse(String(o.body)), n = Number(path.split("/")[2]);
      if (path === "/commits/main") return Response.json({ sha: "v1", commit: { tree: { sha: "t1" } } });
      if (path === "/issues" && body) { issues.push({ number: issues.length + 1, state: "open", ...body }); return Response.json(issues.at(-1)); }
      if (path === "/issues") return Response.json(issues);
      if (path.endsWith("/comments") && body) said.push(`${n}: ${body.body}`);
      else if (o.method === "PATCH") Object.assign(issues[n - 1], body);
      else return new Response("no", { status: 404 });
      return Response.json({});
    });
    try {
      const sync = () => t.action(internal.improve.issues.sync, {});
      await sync(); await sync();
      expect(issues.map((i) => i.state)).toEqual(["open", "open"]); // one each, once
      expect(said).toEqual([]);
      const mine = issues.find((i) => i.body.includes(busy.id));
      mine.state = "closed";
      await sync();
      expect(mine.state).toBe("open");
      expect(said.at(-1)).toMatch(/Reopened by Secretary/);

      const s = (await start(t))!;
      const claim = (why: string) => t.fetch("/research/claim", { method: "POST", body: JSON.stringify({ incident: busy.id, why }), headers: { authorization: `Bearer ${s.id}.${s.secret}` } });
      expect(await (await claim("jobs.example.com matters")).json()).toMatchObject({ error: expect.stringMatching(/where they are applying/) });
      expect(await (await claim("comboboxes are everywhere")).json()).toMatchObject({ incident: busy.id });
      expect(said.at(-1)).toMatch(new RegExp(`${nameOf(s.id)}.* is working on this: comboboxes are everywhere`));
      const comment = (text: string) => t.fetch("/research/issue/comment", { method: "POST", body: JSON.stringify({ text }), headers: { authorization: `Bearer ${s.id}.${s.secret}` } });
      await t.mutation(internal.apply.applicant.saveProfile, { facts: { address: "12 Analytical Row" } });
      expect(await (await comment("lives at 12 analytical row")).json()).toMatchObject({ error: expect.stringMatching(/applicant data/) });
      expect((await comment("the city field is a combobox")).status).toBe(200);
      expect(said.at(-1)).toMatch(/combobox/);

      const title = async (text: string) => (await t.fetch("/research/issue/title", { method: "POST", body: JSON.stringify({ text }), headers: { authorization: `Bearer ${s.id}.${s.secret}` } })).status;
      expect(await title("jobs.example.com: the city field never opens")).toBe(400);
      expect(await title("Greenhouse: typing the phone\n number changes the country")).toBe(200);
      await sync();
      expect(mine.title).toBe("Greenhouse: typing the phone number changes the country"); // and Secretary leaves it so

      const close = (extra: object) => t.run((ctx) => ctx.db.patch(busy.id, { status: "closed", resolution: "the listing closed", ...extra }));
      await close({});
      await sync();
      expect(mine.state).toBe("closed");
      expect(said.at(-1)).toMatch(/Closed by Secretary: resolved/); // where the applicant is applying, no more is said
      mine.state = "open";
      await close({ private: false });
      await sync();
      expect(said.at(-1)).toMatch(/Closed by Secretary: the listing closed/);
    } finally { vi.unstubAllGlobals(); vi.stubEnv("GITHUB_TOKEN", ""); vi.stubEnv("SECRETARY_IMAGE", ""); }
  });

  it("take a held-out form out of the held-out set when an applicant is waiting on it", async () => {
    const { t } = await setup();
    const held = await form(t, "https://jobs.example.com/acme/50", true);
    await t.run(async (ctx) => {
      await ctx.db.insert("applications", { url: "https://jobs.example.com/acme/50", formId: held, state: { kind: "observing" } }); });
    const runId = await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v1", secret: "s", holdout: true, formId: held, files: [] }));
    await t.mutation(api.shared.runs.finish, { ...(await claim(t, runId)), error: "no form found" });
    expect(await t.run(async (ctx) => [(await ctx.db.get(held))!.holdout, (await ctx.db.get(runId))!.holdout])).toEqual([false, false]);
  });
});

describe("the form pool", () => {
  it("names application systems, and holds out one form of every system that reaches three", async () => {
    expect(systemOf("https://job-boards.greenhouse.io/acme/jobs/1")).toBe("greenhouse");
    expect(systemOf("https://jobs.lever.co/acme/1/apply")).toBe("lever");
    expect(systemOf("https://careers.example.com/x")).toBe("example");
    const { t } = await setup();
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await t.mutation(internal.improve.lab.addForm, { url: `https://jobs.lever.co/acme/${i}` }));
    const forms = await t.run((ctx) => ctx.db.query("forms").collect());
    expect(forms.slice(0, 3).some((f) => f.holdout)).toBe(true);
    expect(ids.filter((r) => r.heldOut).length).toBe(forms.filter((f) => f.holdout).length);
    expect(ids.every((r) => r.heldOut ? !("id" in r) : "id" in r)).toBe(true); // a held-out form's id is never given out
  });
});

describe("the researcher's view", () => {
  it("never shows a held-out form, its observation or its runs", async () => {
    const { t } = await setup();
    const open = await form(t, "https://jobs.example.com/acme/1");
    const held = await form(t, "https://jobs.example.com/acme/2", true);
    for (const formId of [open, held]) await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v1", secret: "s", holdout: formId === held, formId, files: [] }));
    const v = await t.query(internal.improve.lab.view, {});
    expect(v.forms.map((f: { id: string }) => f.id)).toEqual([open]);
    expect(v.runs.map((r: { formId: string }) => r.formId)).toEqual([open]);
    expect(JSON.stringify(v)).not.toContain(held);
    await expect(t.query(internal.improve.lab.trialObservation, { version: "v2", formId: held })).rejects.toThrow(/no such form/);
    await expect(t.mutation(internal.improve.lab.trial, { version: "v2", kind: "survey", formId: held })).rejects.toThrow(/no such form/);
  });
});

describe("evaluations", () => {
  type Side = "current" | "candidate";
  /** Finish every queued run of the kind, each side's result as given, per form; answers how many there were. */
  async function finishAll(t: T, kind: "survey" | "fill", res: (side: Side, form: Id<"forms">) => object) {
    const waiting = (await queued(t)).filter((r: { kind: string }) => r.kind === kind);
    for (const { id } of waiting) {
      const r = await claim(t, id);
      const run = (await t.run((ctx) => ctx.db.get(id)))!;
      expect(run.version).toBe(run.side === "current" ? "v1" : "v2");
      await t.mutation(api.shared.runs.finish, { ...r, ...res(run.side!, run.formId) });
    }
    return waiting.length;
  }
  /** testdata.ts's part: a packet for every schema of each form waiting for data. */
  async function data(t: T) {
    for (const e of await t.run((ctx) => ctx.db.query("evaluations").collect()))
      for (const formId of e.forms.filter((f: Id<"forms">) => e.steps?.[f] === "data")) {
        const schemas = await t.query(internal.improve.evaluations.needData, { evaluationId: e._id, formId });
        await t.mutation(internal.improve.evaluations.prepared, { evaluationId: e._id, stage: e.stage!, formId, packets: schemas.map((x: { schema: string }) => ({ schema: x.schema, answers: {}, files: {} })) });
      }
  }
  const read = () => ({ observation: { questions } });
  async function stage(t: T, fills: (side: Side, form: Id<"forms">) => object) {
    const surveys = await finishAll(t, "survey", read);
    await data(t);
    return { surveys, fills: await finishAll(t, "fill", fills) };
  }
  const get = (t: T, id: Id<"evaluations">) => t.run((ctx) => ctx.db.get(id));

  it("screens on 1-5 visible forms, and checks repeats and the current version", async () => {
    const { t } = await setup();
    const a = await form(t, "https://jobs.lever.co/acme/1");
    const h = await form(t, "https://jobs.lever.co/acme/2", true);
    const ask = (x: object) => t.mutation(internal.improve.evaluations.requestEvaluation, { candidate: "v2", note: "x", forms: [a], repeats: 2, ...x });
    await expect(ask({ repeats: 1 })).rejects.toThrow(/at least 2/);
    await expect(ask({ candidate: "v1" })).rejects.toThrow(/current/);
    await expect(ask({ forms: [h] })).rejects.toThrow(/no such form/);
    await expect(ask({ forms: [] })).rejects.toThrow(/1 to 5 forms/);
    const id = await ask({ pr: 7 });
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({ stage: "screen", forms: [a], pr: 7 });
  });

  it("stops at the screen when the candidate is worse there, with the text for the pull request", async () => {
    const { t } = await setup();
    const a = await form(t, "https://jobs.example.com/acme/1");
    const id = await t.mutation(internal.improve.evaluations.requestEvaluation, { candidate: "v2", pr: 7, note: "x", forms: [a], repeats: 2 });
    expect(await stage(t, (side) => side === "candidate" ? { error: "run.ts exited with 1" } : { result: result(1, 1) })).toEqual({ surveys: 2, fills: 4 });
    expect((await t.query(internal.improve.lab.view, {})).thread.at(-1)!.text).toMatch(new RegExp(`${id}.*not kept at the screen`));
    expect(await queued(t)).toEqual([]);
    const e = (await t.query(internal.improve.lab.view, {})).evaluations[0];
    expect(e).toMatchObject({ status: "done", verdict: { kept: false, reasons: ["screen: worse on pass (mean difference per form -1.000)"] } });
  });

  it("goes from the screen to the exam, keeps a candidate better at p <= 0.05, and sees the merge", async () => {
    const { t } = await setup();
    const forms = [];
    for (let i = 0; i < 5; i++) forms.push(await form(t, `https://jobs.lever.co/acme/${i}`));
    const h = await form(t, "https://jobs.lever.co/acme/h", true);
    await form(t, "https://boards.greenhouse.io/other/1", true); // a system with no visible form: not in the exam
    const id = await t.mutation(internal.improve.evaluations.requestEvaluation, { candidate: "v2", pr: 7, note: "better fills", forms: [forms[0]], repeats: 2 });
    const better = (side: Side) => ({ result: side === "candidate" ? result(1, 1) : result(0, 0.5) });
    expect(await stage(t, better)).toEqual({ surveys: 2, fills: 4 });
    const exam = (await get(t, id))!;
    expect(exam).toMatchObject({ status: "running", stage: "full" });
    expect([...exam.forms].sort()).toEqual([...forms, h].sort());
    expect(JSON.stringify((await t.query(internal.improve.lab.view, {})).evaluations)).not.toContain(h); // nor while it runs
    expect(await stage(t, (side, f) => f === h ? { result: result(1, 1) } : better(side))).toEqual({ surveys: 12, fills: 24 });
    expect(await get(t, id)).toMatchObject({ status: "done", verdict: { kept: true, reasons: [] } });
    let v = await t.query(internal.improve.lab.view, {});
    expect(v.thread.map((m: { text: string }) => m.text).join("\n")).toMatch(/passed the screen[\s\S]*: KEPT\./);
    expect(v.status.current).toBe("v1"); // the core does not merge
    await t.mutation(internal.improve.lab.setBase, { sha: "m1" }); // the core read the base branch after the merge
    v = await t.query(internal.improve.lab.view, {});
    expect(v.status.current).toBe("m1");
    expect(v.thread.at(-1)!.text).toMatch(/base branch moved to m1/);
    expect(Object.keys(v)).not.toContain("prs"); // pull requests live on GitHub
    expect(JSON.stringify(v.evaluations)).not.toContain(h); // the held-out form stays hidden
  });

  it("sets an exam of ten forms however many there are, the same one if asked again, another for another incident", async () => {
    const { t } = await setup();
    const make = async (system: string, n: number, holdout = false) => { const ids = []; for (let i = 0; i < n; i++) ids.push(await form(t, `https://jobs.${system}.com/${holdout ? "h" : "v"}/${i}`, holdout)); return ids; };
    const visible = [...await make("one", 20), ...await make("two", 20), ...await make("three", 1)], hidden = await make("one", 6, true);
    const incident = (formId: Id<"forms">) => t.run((ctx) => ctx.db.insert("incidents", { formId, status: "open", version: "v1", problem: "", failures: 1 }));
    const exam = (incidentId: Id<"incidents">) => t.run(async (ctx) => (await examForms(ctx as any, { _id: "e" as any, incidentId })).map((f) => f._id));
    const x = await incident(visible[0]), first = await exam(x);
    expect(first).toHaveLength(10);
    expect(new Set(first).size).toBe(10);
    expect(first[0]).toBe(visible[0]);
    expect(first.filter((f) => hidden.includes(f))).toHaveLength(3);
    expect(first).toContain(visible[40]); // the system with a single form is not crowded out
    expect(await exam(x)).toEqual(first);
    expect(await exam(await incident(visible[0]))).not.toEqual(first);
    await t.run((ctx) => ctx.db.patch(first[1], { closed: "gone" }));
    const after = await exam(x);
    expect(after).toHaveLength(10);
    expect(after).not.toContain(first[1]);
  });

  it("lets GitHub merge only what was kept, and leaves a change to the researcher to the owner", async () => {
    const { t } = await setup();
    let files = [{ filename: "workspace/fill.ts" }];
    const sent: { path: string; body: any }[] = [];
    vi.stubGlobal("fetch", async (url: string, o: RequestInit) => {
      const path = new URL(url).pathname.replace("/repos/owner/copy", "");
      if (path.startsWith("/compare/")) return Response.json({ behind_by: 0, files });
      sent.push({ path, body: JSON.parse(String(o.body)) });
      return Response.json({});
    });
    const verdict = async (kept?: boolean) => {
      sent.length = 0;
      await t.action(internal.improve.issues.verdict, { pr: 7, sha: "abc", text: "said", kept });
      return sent.filter((x) => x.path === "/statuses/abc").map((x) => [x.body.context, x.body.state]);
    };
    try {
      expect(await verdict()).toEqual([]); // past the screen: nothing is decided yet
      expect(await verdict(false)).toEqual([["secretary/exam", "failure"]]);
      expect(await verdict(true)).toEqual([["secretary/exam", "success"]]);
      files = [{ filename: "workspace/fill.ts" }, { filename: "workspace/research.ts" }];
      expect(await verdict(true)).toEqual([["secretary/exam", "pending"]]);
      expect(sent.at(-1)!.body.body).toMatch(/the owner decides/);
    } finally { vi.unstubAllGlobals(); }
  });

  it("voids an evaluation when the core fails", async () => {
    const { t } = await setup();
    const a = await form(t, "https://jobs.example.com/acme/1");
    const id = await t.mutation(internal.improve.evaluations.requestEvaluation, { candidate: "v2", note: "y", forms: [a], repeats: 2 });
    await finishAll(t, "survey", (side) => side === "current" ? { coreError: "checker crashed" } : read());
    const owner = await t.query(internal.improve.lab.ownerStatus, {});
    expect(owner.reports.join()).toMatch(/void: the sealed core failed \(run \w+: checker crashed\)/);
    expect(owner.evaluations.find((e: { _id: string }) => e._id === id)!.status).toBe("void");
  });

  it("asks for one packet per schema, once, and scores a side that could not be answered zero", async () => {
    const { t } = await setup();
    const a = await form(t, "https://jobs.example.com/acme/1");
    const id = await t.mutation(internal.improve.evaluations.requestEvaluation, { candidate: "v2", note: "y", forms: [a], repeats: 2 });
    await finishAll(t, "survey", (side) => ({ observation: { questions: side === "current" ? questions : questions.slice(0, 1) } }));
    const need = await t.query(internal.improve.evaluations.needData, { evaluationId: id, formId: a });
    expect(need).toHaveLength(2);
    const mine = need.find((x: { questions: unknown[] }) => x.questions.length === questions.length)!; // only the current side's could be answered
    const packets = { evaluationId: id, stage: "screen" as const, formId: a, packets: [{ schema: mine.schema, answers: {}, files: {} }] };
    await t.mutation(internal.improve.evaluations.prepared, packets);
    await t.mutation(internal.improve.evaluations.prepared, packets); // made twice
    await t.mutation(internal.improve.evaluations.noData, { evaluationId: id, stage: "screen", formId: a, reason: "late" }); // the data came: nothing to void
    expect(await finishAll(t, "fill", () => ({ result: result(1, 1) }))).toBe(2);
    expect(await get(t, id)).toMatchObject({ status: "done", verdict: { kept: false } });
  });

  it("drops a form both sides found closed, and voids an evaluation whose run died", async () => {
    const { t } = await setup();
    const [a, b] = [await form(t, "https://jobs.example.com/acme/1"), await form(t, "https://jobs.example.com/acme/2")];
    const id = await t.mutation(internal.improve.evaluations.requestEvaluation, { candidate: "v2", note: "y", forms: [a, b], repeats: 2 });
    await finishAll(t, "survey", (_side, f) => f === a ? { closed: "No longer open." } : read());
    expect(await get(t, id)).toMatchObject({ stage: "screen", forms: [b], steps: { [b]: "data" } });
    await data(t);
    const [fill] = await queued(t);
    await claim(t, fill.id);
    await t.run((ctx) => ctx.db.patch(fill.id, { claimedAt: 0 }));
    await t.mutation(internal.shared.runs.expire, {});
    expect(await get(t, id)).toMatchObject({ status: "void" });
  });

  it("runs a trial once, never scored, never serving applicants", async () => {
    const { t } = await setup();
    const app = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/5" });
    const formId = await t.run(async (ctx) => (await ctx.db.get(app.id))!.formId);
    await t.run((ctx) => ctx.db.patch(formId, { holdout: false }));
    const runId = await t.mutation(internal.improve.lab.trial, { version: "v2", kind: "survey", formId });
    const r = await claim(t, runId);
    await t.mutation(api.shared.runs.finish, { ...r, observation: { questions } });
    expect((await t.query(internal.apply.applicant.listApplications, {}))[0].stage).toBe("observing"); // a trial's survey serves no one
    expect(await t.query(internal.improve.lab.trialObservation, { version: "v2", formId })).toMatchObject({ questions });
    const ev = await t.query(internal.improve.lab.events, { since: 0, session: await anySession(t) });
    expect(ev.events.map((e: { text: string }) => e.text).join()).toMatch(new RegExp(`trial survey ${runId} done`));
  });

  it("marks a visible form closed when a survey says so, but never a held-out one", async () => {
    const { t } = await setup();
    const open = await form(t, "https://jobs.example.com/acme/1");
    const held = await form(t, "https://jobs.example.com/acme/2", true);
    for (const formId of [open, held]) {
      const runId = await t.run((ctx) => ctx.db.insert("runs", { kind: "survey", status: "queued", version: "v1", secret: "s", holdout: formId === held, formId, files: [] }));
      const r = await claim(t, runId);
      await t.mutation(api.shared.runs.finish, { ...r, closed: "The job you are looking for is no longer open." });
    }
    expect(await t.run(async (ctx) => [(await ctx.db.get(open))!.closed ?? null, (await ctx.db.get(held))!.closed ?? null]))
      .toEqual(["The job you are looking for is no longer open.", null]);
  });
});

describe("the queue", () => {
  it("starts a box for each run there is room for, and puts a trial whose box died back", async () => {
    vi.useFakeTimers(); // so that what is scheduled is seen, and never runs
    try {
      const { t } = await setup();
      const a = await form(t, "https://jobs.example.com/acme/1");
      const trials: Id<"runs">[] = [];
      for (let i = 0; i < 3; i++) trials.push(await t.mutation(internal.improve.lab.trial, { version: "v2", kind: "survey", formId: a }));
      const status = () => t.run(async (ctx) => Promise.all(trials.map(async (id) => (await ctx.db.get(id))!.status)));
      const boxes = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.startsWith("shared/boxes")).map((f) => (f.args[0] as { id: string }).id));
      await t.mutation(internal.shared.runs.launch, {});
      expect(await status()).toEqual(["queued", "queued", "queued"]); // no image, so nothing starts
      vi.stubEnv("SECRETARY_IMAGE", "secretary:test"); vi.stubEnv("RUN_CONCURRENCY", "2");
      await t.mutation(internal.shared.runs.launch, {});
      await t.mutation(internal.shared.runs.launch, {});
      expect(await status()).toEqual(["running", "running", "queued"]);
      expect(await boxes()).toEqual(trials.slice(0, 2));
      const secret = await t.run(async (ctx) => (await ctx.db.get(trials[0]))!.secret);
      await t.mutation(api.shared.runs.finish, { id: trials[0], secret, observation: { questions } });
      await t.mutation(internal.shared.runs.launch, {});
      expect(await boxes()).toEqual(trials);

      await t.mutation(internal.shared.runs.expire, {});
      expect(await status()).toEqual(["done", "running", "running"]); // recent: left alone
      await t.run((ctx) => ctx.db.patch(trials[1], { claimedAt: 0 }));
      await t.mutation(internal.shared.runs.expire, {});
      expect(await status()).toEqual(["done", "queued", "running"]);
    } finally { vi.useRealTimers(); vi.unstubAllEnvs(); }
  });
});

describe("a ChatGPT plan", () => {
  beforeEach(() => { vi.useFakeTimers(); }); // so that what is scheduled never runs
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("is what a box's model calls use, through its relay and with no token in what it is given, and a session starts none while it is at its limit", async () => {
    const { t } = await setup();
    let limited = true;
    vi.stubEnv("PLAN_KEY", "k");
    const post = (login: object) => t.fetch("/plan", { method: "POST", body: JSON.stringify({ login }), headers: { authorization: "Bearer k" } }).then((r) => r.status);
    const login = { access: "codex-1", account: "acc", until: Date.now() + 3_600_000 };
    expect(await post(login)).toBe(200);
    expect(await t.run((ctx) => ctx.db.query("codex").collect())).toEqual([]); // not asked for, so not kept
    await t.mutation(internal.shared.codex.use, {});
    vi.stubEnv("GITHUB_TOKEN", "x"); vi.stubEnv("SECRETARY_IMAGE", "secretary:test"); vi.stubEnv("CONVEX_CLOUD_URL", "https://cloud.test");
    vi.stubEnv("INFERENCE_BASE_URL", "https://paid.example/v1"); vi.stubEnv("INFERENCE_API_KEY", "sk-paid");
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string, o: any = {}) => {
      if (String(url).includes("/contents/")) return Response.json({ content: btoa(JSON.stringify({ research: { model: "gpt-a", reasoning: "high" } })) });
      if (String(url).endsWith("/responses")) { asked.push(`${url} ${o.headers.authorization}`); return limited ? Response.json({ error: { code: "subscription_sharing_usage_limit_exceeded" } }, { status: 429 }) : new Response('data: {"type":"response.completed"}\n\n'); }
      return String(url).includes("/tarball/") ? new Response("tar") : Response.json({ slug: "bot" });
    });
    const session = async () => {
      const id = await anySession(t);
      await t.run((ctx) => ctx.db.patch(id, { secret: "s" }));
      await t.action(internal.shared.boxes.session, { id, secret: "s", version: "v1" });
      return t.run((ctx) => ctx.db.get(id));
    };
    const survey = async () => { await t.action(internal.shared.boxes.run, { id: await t.mutation(internal.improve.lab.trial, { version: "v2", kind: "survey", formId: await form(t, "https://jobs.example.com/acme/1") }), secret: "s", version: "v2", applicant: false }); return e2b.made.at(-1); };
    const model = (box: string) => t.action(api.shared.boxes.model, { box });
    e2b.made.length = 0;
    await survey().catch(() => {}); // it has not arrived, and nothing else is paid instead
    expect(e2b.made).toEqual([]);
    expect(await post(login)).toBe(200);
    expect(await session()).toBeNull();
    expect(e2b.made).toEqual([]);
    expect(asked.splice(0)).toEqual(["https://chatgpt.com/backend-api/codex/responses Bearer codex-1"]);
    limited = false;
    const made = await survey();
    expect(made.network).toMatchObject({ allowOut: ["*"] });
    expect(made.envs.RELAY).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(made)).not.toContain("codex-1");
    expect(await model(made.metadata.box)).toEqual({ base: "https://chatgpt.com/backend-api/codex", headers: { authorization: "Bearer codex-1", "chatgpt-account-id": "acc", originator: "secretary" }, until: login.until });
    expect(await model("0".repeat(32))).toBeNull(); // no such box
    await session(); // the model answers again, so the pause ends
    expect(asked).toHaveLength(1);

    // Once it ends, research waits, and the owner is told once.
    const now = async () => (await t.query(internal.shared.costs.spending, {})).research.agentsAllowedNow;
    expect(await now()).toBe(1);
    vi.setSystemTime(login.until);
    for (let i = 0; i < 2; i++) await t.mutation(internal.shared.codex.tidy, {});
    expect(await now()).toBe(0);
    expect(await t.run(async (ctx) => (await ctx.db.query("reports").collect()).map((r) => r.text))).toEqual([expect.stringMatching(/no fresh Codex login/)]);
    await post({ ...login, until: Date.now() + 3_600_000 });
    expect(await now()).toBe(1);
    expect(await t.mutation(internal.shared.codex.disconnect, {})).toMatch(/no longer uses/);
    expect(await t.run((ctx) => ctx.db.query("codex").collect())).toEqual([]);
  });

  it("is not in a box paid for with an API key, which E2B adds on the way out", async () => {
    const { t } = await setup();
    vi.stubEnv("GITHUB_TOKEN", "x"); vi.stubEnv("SECRETARY_IMAGE", "secretary:test"); vi.stubEnv("CONVEX_CLOUD_URL", "https://cloud.test");
    vi.stubEnv("INFERENCE_BASE_URL", "https://paid.example/v1"); vi.stubEnv("INFERENCE_API_KEY", "sk-paid");
    vi.stubGlobal("fetch", async () => new Response("tar"));
    e2b.made.length = 0;
    await t.action(internal.shared.boxes.run, { id: await t.mutation(internal.improve.lab.trial, { version: "v2", kind: "survey", formId: await form(t, "https://jobs.example.com/acme/1") }), secret: "s", version: "v2", applicant: false });
    expect(e2b.made).toMatchObject([{ network: { rules: { "paid.example": [{ transform: { headers: { authorization: "Bearer sk-paid" } } }] } }, envs: { RELAY: "", INFERENCE_BASE_URL: "https://paid.example/v1" } }]);
    expect(JSON.stringify(e2b.made[0].envs)).not.toContain("sk-paid");
    expect(await t.action(api.shared.boxes.model, { box: e2b.made[0].metadata.box })).toBeNull(); // no key is handed out
  });

  it("can run its boxes on Modal, which hold as little, and reach as little, as on E2B", async () => {
    const { t } = await setup();
    vi.stubEnv("GITHUB_TOKEN", "x"); vi.stubEnv("SECRETARY_IMAGE", "secretary:test"); vi.stubEnv("CONVEX_CLOUD_URL", "https://cloud.test"); vi.stubEnv("BOXES", "modal");
    vi.stubEnv("INFERENCE_BASE_URL", "https://paid.example/v1"); vi.stubEnv("INFERENCE_API_KEY", "sk-paid");
    vi.stubGlobal("fetch", async (url: string) => String(url).includes("/tarball/") ? new Response("tar") : Response.json({ seen: [{ url: "https://cdn.example.net/a.js" }] }));
    e2b.made.length = modal.made.length = modal.secrets.length = 0;
    const formId = await form(t, "https://jobs.example.com/acme/1");
    const start = async (applicant: boolean) => { const id = await t.mutation(internal.improve.lab.trial, { version: "v2", kind: "survey", formId });
      await t.run((ctx) => ctx.db.patch(id, { secret: "s" })); await t.action(internal.shared.boxes.run, { id, secret: "s", version: "v2", applicant }); return { box: modal.made.at(-1), run: (await t.run((ctx) => ctx.db.get(id)))! }; };
    const routes = (box: any) => box.outboundPolicy._routes.map((r: any) => ({ ...r._match, block: r._block }));

    // Paid by use: the key is added outside, and is in nothing the box is given.
    const { box: open } = await start(false);
    expect(open).toMatchObject({ image: "secretary:test", encryptedPorts: [], timeoutMs: 3_600_000, env: { RELAY: "", BOX: open.tags.box, VNC_PASSWORD: "" } });
    expect(JSON.stringify([open.env, open.command])).not.toContain("sk-paid");
    expect(modal.secrets[0].envDict).toEqual({ HEADER_0: "Bearer sk-paid" });
    expect(routes(open)).toMatchObject([{ domains: ["paid.example"], headerReplacements: [{ headers: { authorization: "$HEADER_0" } }] }, { block: false }]);
    expect(await t.action(api.shared.boxes.model, { box: open.tags.box })).toBeNull(); // no key is handed out

    // An applicant's fill reaches only what it needs, and has a live view.
    const { box: fill, run } = await start(true);
    expect(routes(fill)).toMatchObject([{ domains: ["paid.example"] }, { domains: ["cloud.test", "example.com", "*.example.com"] }, { block: true }]);
    expect([fill.encryptedPorts, run.liveUrl]).toEqual([[6080], `https://live.modal.test/vnc.html?autoconnect=1&resize=scale&password=${fill.env.VNC_PASSWORD}`]);

    // A ChatGPT plan: through the relay, with nothing decrypted, and only for a box that runs.
    await t.mutation(internal.shared.codex.use, {});
    await t.mutation(internal.shared.quota.saveLogin, { access: "codex-1", account: "acc", until: Date.now() + 3_600_000 });
    const { box: plan } = await start(true);
    expect(plan.outboundPolicy._allowTlsDecryption).toBe(false);
    expect(routes(plan)[0]).toMatchObject({ domains: ["chatgpt.com"] });
    expect(plan.env.RELAY).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify([plan.env, plan.command])).not.toContain("codex-1");
    expect(await t.action(api.shared.boxes.model, { box: plan.tags.box })).toMatchObject({ headers: { authorization: "Bearer codex-1" } });
    await t.action(api.shared.boxes.close, { box: plan.tags.box });
    expect([plan.running, fill.running]).toEqual([false, true]);
    expect(await t.action(api.shared.boxes.model, { box: plan.tags.box })).toBeNull();
    expect(e2b.made).toEqual([]);
  });

  it("leaves half of Modal's free month for applying, and counts nothing by the month on E2B", async () => {
    const { t } = await setup(), said = () => t.query(internal.shared.costs.spending, {}), day = 86_400_000;
    const box = (usd: number, trigger: "research" | "asked") => t.run((ctx) => ctx.db.insert("costs", { trigger, what: "box", usd }));
    await box(8, "research"); await box(20, "asked");
    vi.setSystemTime(Date.now() + 2 * day);
    await box(6.5, "research");
    expect((await said()).research.leftUsd).toBe(3.5);
    vi.stubEnv("BOXES", "modal");
    expect(await said()).toMatchObject({ research: { leftUsd: 0.5 }, sandboxes: { on: "Modal", researchLeftUsd: 0.5 } });
    vi.setSystemTime(Date.now() + 30 * day);
    expect((await said()).sandboxes!.researchLeftUsd).toBe(8.5); // the first is over a month ago
  });

  it("takes a login with its own key alone", async () => {
    const { t } = await setup(), login = { access: "a", account: "acc", until: Date.now() + 9_000_000 };
    await t.mutation(internal.shared.codex.use, {});
    const post = (body: object, key = "k") => t.fetch("/plan", { method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${key}` } }).then((r) => r.status);
    expect(await post({ login }, "undefined")).toBe(401); // no key is set
    vi.stubEnv("PLAN_KEY", "k");
    expect(await post({ login }, "other")).toBe(401);
    expect(await post({})).toBe(400);
    expect(await post({ login: { ...login, until: "soon" } })).toBe(400);
    expect(await t.run((ctx) => ctx.db.query("codex").first())).not.toHaveProperty("access");
    expect(await post({ login })).toBe(200);
    expect(await t.run((ctx) => ctx.db.query("codex").first())).toMatchObject(login);
  });

  it("counts no dollars for its model calls, only for boxes", async () => {
    const { t } = await setup();
    const own = () => t.mutation(internal.shared.costs.own, { model: "gpt-6.2-sol", input: 1_000_000, cached: 0, output: 0 });
    const left = async () => (await t.query(internal.shared.costs.spending, {})).research.leftUsd;
    await own();
    const before = await left();
    expect(before).toBeLessThan(10);
    vi.stubEnv("INFERENCE_PLAN", "chatgpt"); // an endpoint in front of a plan
    await own();
    expect(await left()).toBe(before);
    const said = await t.query(internal.shared.costs.spending, {});
    expect(said).toMatchObject({ chatgptPlan: expect.stringMatching(/no reading/), research: { agentsAllowedNow: 1 } });
  });

  it("holds test fills and evaluations while it has nothing to spare, not a researcher's trial or the applicant's own", async () => {
    const { t } = await setup(), formId = await form(t, "https://jobs.example.com/acme/1");
    vi.stubEnv("INFERENCE_PLAN", "chatgpt"); vi.stubEnv("SECRETARY_IMAGE", "secretary:test");
    await t.mutation(internal.shared.quota.save, { at: Date.now(), windows: [{ used: 35, minutes: 300, resetsAt: Date.now() + 9_000_000 }] }); // 15% in reserve, all of it kept
    const run = { status: "queued" as const, version: "v1", secret: "s", holdout: false, formId, files: [] };
    const ids = await t.run((ctx) => Promise.all([ctx.db.insert("runs", { ...run, kind: "survey", why: "asked" }), ctx.db.insert("runs", { ...run, kind: "survey", trial: true }), ctx.db.insert("runs", { ...run, kind: "fill" })]));
    await t.mutation(internal.shared.runs.launch, {});
    expect(await t.run((ctx) => Promise.all(ids.map(async (id) => (await ctx.db.get(id))!.status)))).toEqual(["running", "running", "queued"]);
  });

  it("asks what is used before it starts anything of its own on a Codex login, and then goes by the answer", async () => {
    const { t } = await setup(), formId = await form(t, "https://jobs.example.com/acme/1");
    vi.stubEnv("SECRETARY_IMAGE", "secretary:test");
    let asked = 0, used = 90;
    vi.stubGlobal("fetch", async (url: string) => {
      if (!String(url).startsWith("https://chatgpt.com/")) return Response.json({ content: btoa(JSON.stringify({ research: { model: "m", reasoning: "low" } })) });
      asked++;
      return new Response("", { headers: { "x-codex-primary-used-percent": String(used), "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 9000) } });
    });
    await t.mutation(internal.shared.codex.use, {});
    await t.mutation(internal.shared.quota.saveLogin, { access: "a", account: "acc", until: Date.now() + 86_400_000 });
    const id = await t.run((ctx) => ctx.db.insert("runs", { status: "queued", version: "v1", secret: "s", holdout: false, formId, files: [], kind: "fill" }));
    const next = async () => { await t.mutation(internal.shared.runs.launch, {}); const { status } = (await t.run((ctx) => ctx.db.get(id)))!; return status; };
    const heard = () => t.action(internal.shared.quota.look, { version: "v1" });
    expect(await next()).toBe("queued"); // it asks first
    expect(await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("quota")).length)).toBe(1);
    await heard();
    expect(await next()).toBe("queued"); // 90% used halfway through
    expect((await t.query(internal.shared.costs.spending, {})).chatgptPlan).toMatchObject({ recent: true, windows: [{ hours: 5, usedPercent: 90, inReservePercent: -40 }] });
    used = 10; const before = asked;
    await heard();
    expect(asked).toBe(before + 1);
    expect(await next()).toBe("running");
  });

  it("goes by the applicant's own share, a window that has not begun, and what sessions took", async () => {
    const { t } = await setup(), H = 3_600_000, t0 = Date.now();
    vi.stubEnv("INFERENCE_PLAN", "chatgpt");
    const save = (used: number, session?: Id<"research">, resetsAt = t0 + 5 * H) => t.mutation(internal.shared.quota.save, { at: Date.now(), windows: [{ used, minutes: 300, resetsAt }], session });
    const said = () => t.query(internal.shared.costs.spending, {});
    // Nothing used, so each answer says that all five hours are still to come.
    await save(0);
    vi.setSystemTime(t0 + 2 * H);
    await save(0, undefined, Date.now() + 5 * H);
    expect(await said()).toMatchObject({ research: { agentsAllowedNow: 2 }, chatgptPlan: { windows: [{ inReservePercent: 40, sparePercent: 20 }] }, pace: { keepPercent: 20 } });
    await t.mutation(internal.apply.applicant.saveSettings, { keep: 30 });
    expect(await said()).toMatchObject({ research: { agentsAllowedNow: 1 }, pace: { keepPercent: 30, why: expect.stringMatching(/leaves the applicant 30% in reserve\. 10% is spare.*a guess/) } });
    expect(await t.mutation(internal.apply.applicant.saveSettings, { keepWeek: -10 })).toMatch(/may run out before the week resets/);
    expect(await t.mutation(internal.apply.applicant.saveSettings, { keepWeek: 0 })).toBeNull();
    // Two side by side took 8 points, so 4 each; then one alone took 2, and one that ended at once says nothing.
    const start = (used: number) => t.run((ctx) => ctx.db.insert("research", { status: "running", heartbeat: 0, costUsd: 0, tokens: { input: 0, cached: 0, output: 0 } })).then(async (id) => { await save(used, id); return id; });
    const end = async (id: Id<"research">, used: number) => { await t.run((ctx) => ctx.db.patch(id, { status: "ended", endedAt: Date.now() })); await save(used, id); return (await t.run((ctx) => ctx.db.get(id)))!.quota!.took?.[0].points; };
    const wait = (min: number) => vi.setSystemTime(Date.now() + min * 60_000);
    const a = await start(0), b = await start(0);
    wait(20);
    await t.run((ctx) => ctx.db.patch(b, { status: "ended", endedAt: Date.now() }));
    expect([await end(a, 8), await end(b, 8)]).toEqual([4, 4]);
    expect((await said()).pace!.why).toMatch(/about 10%, a guess/);
    const c = await start(8); wait(20);
    expect(await end(c, 10)).toBeCloseTo(2, 1);
    const d = await start(10); wait(1);
    expect(await end(d, 30)).toBeUndefined();
    expect((await said()).pace!.why).toMatch(/about 4%, going by the last ones/);
  });

  it("makes what the applicant asked for wait at the limit, if it needs the model, and go on first after it, with nothing counted as broken", async () => {
    const { t } = await setup(), url = "https://jobs.example.com/acme/1", formId = await form(t, url);
    const app = await t.run(async (ctx) => {
      const runId = await ctx.db.insert("runs", { kind: "survey", status: "done", version: "v1", secret: "s", holdout: false, formId, files: [] });
      return ctx.db.insert("applications", { url, formId, state: { kind: "ready" }, observationId: await ctx.db.insert("observations", { formId, version: "v1", runId, questions: [] }) });
    });
    vi.stubEnv("INFERENCE_PLAN", "chatgpt"); vi.stubEnv("SECRETARY_IMAGE", "secretary:test");
    const limit = { kind: "usage" as const, resetsAt: Date.now() + 2 * 3_600_000 }, coreError = "the model's account has reached its usage limit";
    const launch = () => t.mutation(internal.shared.runs.launch, {}), standing = async (id: string) => (await t.query(internal.apply.applicant.listApplications, {})).find((a) => a.id === id)!;
    const running = () => t.run(async (ctx) => (await ctx.db.query("runs").collect()).filter((r) => r.status === "running"));
    // A fill goes back to ready, and is not started again before the limit is over.
    await t.mutation(internal.apply.applicant.startFill, { id: app });
    await launch();
    const [fill] = await running();
    await t.mutation(api.shared.runs.finish, { id: fill._id, secret: fill.secret, coreError, limit });
    expect(await standing(app)).toMatchObject({ stage: "ready", waitingFor: "secretary", next: expect.stringMatching(/has to wait: the model's account has reached its usage limit. Secretary looks again/) });
    await expect(t.mutation(internal.apply.applicant.startFill, { id: app })).rejects.toThrow(/cannot be filled yet/);
    // Another form is still tried, as it may need no model. This one does.
    const other = await t.mutation(internal.apply.applicant.track, { url: "https://jobs.example.com/acme/other" });
    await launch();
    const [survey] = await running();
    expect(survey.kind).toBe("survey");
    await t.mutation(api.shared.runs.finish, { id: survey._id, secret: survey.secret, coreError, limit });
    await launch();
    expect(await running()).toEqual([]);
    expect(await standing(other.id)).toMatchObject({ stage: "observing", next: expect.stringMatching(/as soon as it can/) });
    expect(await t.run(async (ctx) => [await ctx.db.query("incidents").collect(), await ctx.db.query("reports").collect(), (await ctx.db.query("pause").first())!.tries])).toEqual([[], [], 1]);
    // Somebody looks when it should be over, also with no research agent.
    const looks = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("quota") && f.name.includes("look")));
    expect(looks.map((f) => f.scheduledTime)).toEqual([limit.resetsAt + 60_000]);
    vi.setSystemTime(limit.resetsAt + 60_000);
    await t.run(async (ctx) => ctx.db.patch((await ctx.db.query("subscriptions").first())!._id, { until: Date.now() + 3_600_000 }));
    await t.mutation(internal.shared.quota.looked, {});
    await launch();
    expect((await running()).map((r) => r._id)).toEqual([survey._id]);
    expect(await standing(app)).toMatchObject({ waitingFor: "applicant", next: expect.stringMatching(/start_fill/) });
    expect((await news(t)).map((n) => [n.id, n.what])).toEqual([[app, "waits"], [other.id, "waits"], [app, "goesOn"]]);
    await t.mutation(internal.apply.applicant.startFill, { id: app });
  });
});

describe("GitHub and projects", () => {
  it("keeps how each project may be spoken of", async () => {
    const { t } = await setup();
    const project = { name: "Secretary", summary: "s" };
    await expect(t.mutation(internal.apply.projects.saveProject, { ...project, disclosure: "describe" })).rejects.toThrow(/described/);
    await t.mutation(internal.apply.projects.saveProject, { ...project, disclosure: "describe", described: "an agentic job application system" });
    await t.mutation(internal.apply.projects.saveProject, { ...project, summary: "s2", disclosure: "name" });
    expect(await t.query(internal.apply.projects.projects, {})).toEqual([{ name: "Secretary", repo: null, summary: "s2", disclosure: "name", described: "an agentic job application system" }]);
  });

  it("reads the applicant's repositories with their token", async () => {
    const { t } = await setup(), asked: string[] = [];
    await expect(t.action(internal.apply.projects.repositories, {})).rejects.toThrow(/GITHUB_READ_TOKEN/);
    vi.stubEnv("GITHUB_READ_TOKEN", "read-only");
    vi.stubGlobal("fetch", async (url: string, o: { headers: { authorization: string } }) => { asked.push(o.headers.authorization);
      return Response.json([{ full_name: "ada/engine", private: true, description: null, language: "TypeScript", pushed_at: "2026-12-01T00:00:00Z", stargazers_count: 0, html_url: "u" }]); });
    try {
      expect(await t.action(internal.apply.projects.repositories, {})).toMatchObject({ repositories: [{ repo: "ada/engine", private: true }] });
      expect(asked).toEqual(["Bearer read-only"]);
    } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
  });
});
