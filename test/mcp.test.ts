/// <reference types="vite/client" />
// The owner's agent, with the official MCP client against the real address.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { convexTest } from "convex-test";
import { register as registerSignIn } from "@convex-dev/mcp/test";
import { register } from "@convex-dev/state-machines/test";
import { Webhook } from "standardwebhooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { api, internal } from "../convex/_generated/api";
import type { MutationCtx } from "../convex/shared/functions";
import schema from "../convex/schema";
import { publish } from "../convex/apply/events";
import { sha256 } from "../convex/shared/lib";

const modules = import.meta.glob("../convex/**/*.*s");
beforeEach(() => { vi.stubEnv("MCP_KEY", "mcp-key"); });
afterEach(() => vi.unstubAllEnvs());

function world() {
  const t = convexTest(schema, modules);
  register(t);
  registerSignIn(t);
  const connect = async (bearer = "mcp-key") => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL("https://site.test/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } }, fetch: (url, init) => t.fetch(new URL(url).pathname, init) }));
    return async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] };
      return { error: !!r.isError, text: r.content[0].text, client };
    };
  };
  return { t, connect };
}

it("keeps the applicant's profile, and tracks an application", async () => {
  const { t, connect } = world();
  const call = await connect();
  await call("save_profile", { facts: { name: "Ada" } });
  expect(JSON.parse((await call("get_profile")).text).profile).toEqual({ name: "Ada" });
  await t.mutation(internal.improve.lab.setBase, { sha: "v1" });
  const empty = JSON.parse((await call("list_applications")).text);
  const tracked = await call("track_application", { url: "https://jobs.example.com/acme/1" });
  expect(tracked.error, tracked.text).toBe(false);
  expect(empty.next).toMatch(/address of a job/); // with nothing tracked, a job is all it asks for
  expect(JSON.parse(tracked.text).next).toMatch(/recurring check of list_applications/); // an agent shown only results still learns how it goes
  expect(JSON.parse((await call("list_applications")).text)).toMatchObject([{ stage: "observing" }]);
});

it("starts with nothing about the applicant, keeps one row of it, and gives a PDF it makes by link", async () => {
  const { t, connect } = world(), call = await connect();
  expect(JSON.parse((await call("get_profile")).text)).toEqual({ profile: {}, settings: { tailor: null, agents: null, keep: null, keepWeek: null, github: false } });
  await call("save_settings", { tailor: true });
  await call("save_profile", { facts: { name: "Ada" } });
  const made = await call("make_document", { name: "CV", markdown: "# Ada" });
  expect(made.error, made.text).toBe(false);
  const { documentId, url } = JSON.parse(made.text);
  expect(url).toMatch(/^https:/);
  expect(JSON.parse((await call("list_documents")).text)).toMatchObject([{ id: documentId, name: "CV", made: true }]);
  expect(await t.run((ctx) => ctx.db.query("applicant").collect())).toMatchObject([{ profile: { name: "Ada" }, settings: { tailor: true } }]);
});

it("tells the owner's agent what was spent and the limit on research", async () => {
  const { t, connect } = world();
  vi.stubEnv("RESEARCH_DAY_USD", "4");
  await t.run(async (ctx) => {
    await ctx.db.insert("costs", { trigger: "research", what: "box", usd: 1.5 });
    await ctx.db.insert("costs", { trigger: "asked", what: "box", usd: 0.25 });
  });
  expect(JSON.parse((await (await connect())("get_spending")).text)).toMatchObject({ last24Hours: { applyingUsd: 0.25, researchUsd: 1.5 },
    research: { on: false, limitUsdIn24Hours: 4, leftUsd: 2.5, toChangeLimit: expect.stringMatching(/RESEARCH_DAY_USD/) } });
});

it("lets the applicant's agent say how many research agents work at once, and see what is being fixed", async () => {
  const { connect } = world(), call = await connect();
  vi.stubEnv("RESEARCHER_APP_KEY", "key");
  expect(JSON.parse((await call("list_repairs")).text)).toMatchObject({ open: [], closedThisWeek: [], agents: { mostAtOnce: 3, startByThemselves: expect.stringMatching(/^yes/) } });
  await call("save_settings", { tailor: true });
  expect((await call("save_settings", { agents: 0 })).error).toBe(false);
  expect((await call("save_settings", { agents: 50 })).error).toBe(true);
  expect(JSON.parse((await call("get_profile")).text).settings).toMatchObject({ tailor: true, agents: 0 });
  expect(JSON.parse((await call("list_repairs")).text).agents).toMatchObject({ mostAtOnce: 0, startByThemselves: expect.stringMatching(/^no/) });
  expect(JSON.parse((await call("get_spending")).text).research).toMatchObject({ on: false, agentsAtOnce: 0 });
});

it("says what went wrong in words", async () => {
  const { connect } = world();
  const call = await connect();
  expect(await call("track_application", { url: "not an address" })).toMatchObject({ error: true });
  expect(await call("save_project", { name: "x", summary: "s", disclosure: "describe" })).toMatchObject({ error: true, text: expect.stringMatching(/^a project described without its name/) });
});

describe("signing in", () => {
  beforeEach(() => { vi.stubEnv("CONVEX_SITE_URL", "https://site.test"); });
  const back = "https://agent.example.com/callback";

  /** An agent that is given only the address, using the official client's own sign-in. */
  async function agent() {
    const { t } = world(), address = await t.query(internal.apply.mcp.address, {});
    const kept: { client?: any; tokens?: any; verifier?: string; page?: URL } = {};
    const authProvider = {
      redirectUrl: back, clientMetadata: { client_name: "<b>Dot</b>", redirect_uris: [back], token_endpoint_auth_method: "none" }, state: () => "s1",
      clientInformation: () => kept.client, saveClientInformation: (c: any) => { kept.client = c; },
      tokens: () => kept.tokens, saveTokens: (x: any) => { kept.tokens = x; },
      redirectToAuthorization: (u: URL) => { kept.page = u; }, saveCodeVerifier: (x: string) => { kept.verifier = x; }, codeVerifier: () => kept.verifier!,
    };
    const site = (to: any, init?: any) => { const u = new URL(to); return t.fetch(u.pathname + u.search, init); };
    const transport = () => new StreamableHTTPClientTransport(new URL(address), { authProvider, fetch: site });
    const first = transport();
    await expect(new Client({ name: "test", version: "1" }).connect(first)).rejects.toThrow();
    const sent = await site(kept.page!), page = sent.headers.get("location")!;
    const say = (form: Record<string, string>) => site("https://site.test/connect", { method: "POST", body: new URLSearchParams({ request: new URL(page).searchParams.get("request")!, ...form }).toString() });
    const tools = async () => { const c = new Client({ name: "test", version: "1" }); await c.connect(transport()); return (await c.listTools()).tools.length; };
    return { t, address, kept, page, site, say, first, tools };
  }

  it("lets in an agent the owner says yes to, and no key is ever in an address", async () => {
    const { address, page, site, say, first, tools, kept } = await agent();
    expect(address).toBe("https://site.test/mcp");
    expect(page).toMatch(/^https:\/\/site\.test\/connect\?request=/);
    const shown = await site(page), html = await shown.text();
    expect(html).toContain("agent.example.com");
    expect(html).not.toContain("<b>Dot</b>"); // what it calls itself is text, not page
    expect(shown.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");

    const wrong = await say({ say: "yes", key: "guess" });
    expect([wrong.status, await wrong.text()]).toEqual([403, expect.stringMatching(/isn't the key/)]);
    const yes = new URL((await say({ say: "yes", key: " mcp-key\n" })).headers.get("location")!);
    expect(yes.origin + yes.pathname).toBe(back);
    expect(yes.searchParams.get("state")).toBe("s1");
    expect(String(yes)).not.toContain("mcp-key");
    expect((await say({ say: "yes", key: "mcp-key" })).status).toBe(404); // answered once
    await first.finishAuth(yes.searchParams);
    expect(await tools()).toBeGreaterThan(10);
    expect(JSON.stringify(kept.tokens)).not.toContain("mcp-key");
  });

  it("takes a one-time code in place of the key, once and for 15 minutes", async () => {
    const { t, say, first, tools } = await agent(), code = await t.mutation(internal.apply.signin.code, {});
    expect(code).toMatch(/^([A-Z2-7]{5}-){3}[A-Z2-7]{5}$/);
    expect(JSON.stringify(await t.run((ctx) => ctx.db.query("codes").collect()))).not.toContain(code.replaceAll("-", ""));
    expect((await say({ say: "yes", key: "AAAAA-AAAAA-AAAAA-AAAAA" })).status).toBe(403);
    await first.finishAuth(new URL((await say({ say: "yes", key: ` ${code.toLowerCase().replaceAll("-", " ")}` })).headers.get("location")!).searchParams);
    expect(await tools()).toBeGreaterThan(10);
    const spend = async (c: string) => t.mutation(internal.apply.signin.spend, { hash: await sha256(c.replaceAll("-", "")) });
    expect(await spend(code)).toBe(false);
    const late = await t.mutation(internal.apply.signin.code, {});
    await t.run(async (ctx) => { for (const c of await ctx.db.query("codes").collect()) await ctx.db.patch("codes", c._id, { until: Date.now() - 1 }); });
    expect(await spend(late)).toBe(false);
  });

  it("is over for every agent when the key changes", async () => {
    const { say, first, tools, t, kept } = await agent();
    await first.finishAuth(new URL((await say({ say: "yes", key: "mcp-key" })).headers.get("location")!).searchParams);
    expect(await tools()).toBeGreaterThan(10);
    vi.stubEnv("MCP_KEY", "another");
    expect((await t.fetch("/mcp", { method: "POST", headers: { authorization: `Bearer ${kept.tokens.access_token}` } })).status).toBe(401);
  });

  it("gives a refused agent nothing", async () => {
    const { say } = await agent();
    const no = new URL((await say({ say: "no" })).headers.get("location")!);
    expect([no.searchParams.get("error"), no.searchParams.get("code")]).toEqual(["access_denied", null]);
  });
});

it("is closed without the key, and absent until one is set", async () => {
  vi.stubEnv("CONVEX_SITE_URL", "https://site.test");
  const { t, connect } = world();
  await expect(connect("guess")).rejects.toThrow();
  for (const to of ["/mcp", "/mcp/", "/mcp/mcp-key"]) expect((await t.fetch(to, { method: "POST" })).ok, to).toBe(false);
  vi.stubEnv("MCP_KEY", "");
  await expect(t.query(internal.apply.mcp.address, {})).rejects.toThrow(/Set MCP_KEY first/);
  expect((await t.fetch("/mcp", { method: "POST", headers: { authorization: "Bearer " } })).status).toBe(404);
});

// What a subscribed agent's address receives. webhook.ts posts with Node's https, so that is what is replaced; the signing is real.
const posted: { url: string; headers: Record<string, string>; body: any; raw: string }[] = [];
let answer: (body: any) => { status: number; body?: string };
vi.mock("node:https", () => ({
  request: (url: URL, options: { headers: Record<string, string> }, done: (res: unknown) => void) => ({
    on: () => {},
    end: (raw: string) => {
      const body = JSON.parse(raw), said = answer(body);
      posted.push({ url: String(url), headers: options.headers, body, raw });
      const on: Record<string, (part?: string) => void> = {};
      const res = { statusCode: said.status, setEncoding: () => res, on: (name: string, f: () => void) => { on[name] = f; return res; } };
      done(res);
      on.data(said.body ?? "");
      on.end();
    },
  }),
}));

const secret = (fill: number) => `whsec_${btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)))}`;
const url = "https://agent.example.com/callback/1";
const anything = z.looseObject({});

describe("events", () => {
  beforeEach(() => { vi.useFakeTimers(); posted.length = 0; answer = (b) => ({ status: 200, body: JSON.stringify({ challenge: b.challenge }) }); });
  afterEach(() => { vi.useRealTimers(); });

  async function subscribed() {
    const w = world();
    const { client } = await (await w.connect())("list_applications");
    const send = (method: string, params: Record<string, unknown> = {}) => client.request({ method, params }, anything) as Promise<any>;
    const ask = (over: Record<string, unknown> = {}) => send("events/subscribe", { name: "application.updated", arguments: {}, delivery: { mode: "webhook", url, secret: secret(1) }, cursor: null, ...over });
    const applicationId = await w.t.run(async (ctx) => {
      const formId = await ctx.db.insert("forms", { url: "https://jobs.example.com/acme/1", system: "x", holdout: false });
      return ctx.db.insert("applications", { url: "https://jobs.example.com/acme/1", formId, state: { kind: "answering" } });
    });
    // Its own mutation, as a run's end is, and only the scheduled posts of it are run here.
    const happens = async (name: "formRead" | "review") => {
      await w.t.run(async (ctx) => { await publish(ctx as unknown as MutationCtx, name, applicationId); });
      return waiting();
    };
    const waiting = () => w.t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.startsWith("apply/webhook") && f.state.kind === "pending"));
    const post = async (due: { args: any[] }[]) => { for (const f of due) await w.t.action(internal.apply.webhook.deliver, f.args[0]); };
    return { ...w, client, send, ask, happens, waiting, post, applicationId };
  }

  it("are offered, to clients of either version", async () => {
    const { t, send } = await subscribed();
    expect((await send("events/list")).events).toMatchObject([{ name: "application.updated", delivery: ["webhook"] }]);
    const modern = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode: "auto" } });
    await modern.connect(new StreamableHTTPClientTransport(new URL("https://site.test/mcp"), {
      requestInit: { headers: { authorization: "Bearer mcp-key" } }, fetch: (to, init) => t.fetch(new URL(to).pathname, init) }));
    expect(modern.getProtocolEra()).toBe("modern");
    // The client drops capabilities it has no name for, so look at what is sent.
    const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
    for (const [method, params] of [["initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }], ["server/discover", { _meta: meta }]] as const) {
      const sent = await t.fetch("/mcp", { method: "POST", headers: { authorization: "Bearer mcp-key", "content-type": "application/json", accept: "application/json, text/event-stream",
        ...(method === "initialize" ? {} : { "mcp-protocol-version": "2026-07-28", "mcp-method": method }) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      expect(await sent.text()).toMatch(/"capabilities":\{"events":\{\},"extensions":\{"io.modelcontextprotocol\/events":\{\}\}/);
    }
    expect((await modern.request({ method: "events/list", params: {} }, anything) as any).events).toHaveLength(1);
    expect((await modern.listTools()).tools.find((x) => x.name === "list_applications")?.annotations).toMatchObject({ readOnlyHint: true });
    expect((await modern.listTools()).tools.find((x) => x.name === "make_document")?.annotations).toMatchObject({ readOnlyHint: false });
  });

  it("reach an address that asked for them, signed with its secret, saying what happened as fact", async () => {
    const { ask, happens, post, applicationId } = await subscribed();
    const s = await ask();
    expect(posted[0].body).toMatchObject({ type: "verification" });
    expect(new Webhook(secret(1)).verify(posted[0].raw, posted[0].headers)).toBeTruthy();
    expect(await ask()).toMatchObject({ id: s.id, cursor: null, truncated: false });
    expect(posted).toHaveLength(1); // the address was already asked
    await post(await happens("review"));
    const { body, headers, raw } = posted[1];
    expect(body).toMatchObject({ name: "application.updated", cursor: null, data: { what: "review", application: applicationId, listing: "https://jobs.example.com/acme/1" } });
    expect(headers).toMatchObject({ "webhook-id": body.eventId, "x-mcp-subscription-id": s.id });
    expect(new Webhook(secret(1)).verify(raw, headers)).toBeTruthy();
    expect(() => new Webhook(secret(2)).verify(raw, headers)).toThrow();
  });

  it("are signed with the old secret and the new when the agent changes it", async () => {
    const { ask, happens, post } = await subscribed();
    await ask();
    await ask({ delivery: { mode: "webhook", url, secret: secret(2) } });
    await post(await happens("formRead"));
    const { raw, headers } = posted.at(-1)!;
    for (const n of [1, 2]) expect(new Webhook(secret(n)).verify(raw, headers)).toBeTruthy();
  });

  it("are posted again under the same id if the address fails, and not if it refuses", async () => {
    const { ask, happens, waiting, post } = await subscribed();
    await ask();
    answer = () => ({ status: 503 });
    const [first] = await happens("formRead");
    await post([first]);
    const [, again] = await waiting();
    expect(again.args[0]).toMatchObject({ tries: 1, body: (first.args[0] as { body: string }).body });
    answer = () => ({ status: 410 });
    await post([again]);
    expect(await waiting()).toHaveLength(2);
  });

  it("stop when the agent unsubscribes, or does not ask again in time", async () => {
    const { t, ask, send, happens } = await subscribed();
    await ask();
    await send("events/unsubscribe", { name: "application.updated", arguments: {}, delivery: { url } });
    expect(await happens("formRead")).toHaveLength(0);
    expect(Date.parse((await ask({ ttlMs: 120_000 })).refreshBefore) - Date.now()).toBe(120_000);
    vi.setSystemTime(Date.now() + 121_000);
    expect(await happens("formRead")).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.query("subscriptions").collect())).toEqual([]);
  });

  it("are refused where they should not go", async () => {
    const { t, ask } = await subscribed();
    answer = () => ({ status: 200, body: "{}" });
    await expect(ask()).rejects.toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });
    answer = () => ({ status: 500 });
    await expect(ask()).rejects.toMatchObject({ code: -32015, data: { reason: "http_5xx" } });
    const asked = posted.length;
    for (const to of ["https://127.0.0.1/x", "https://[::1]/x", "https://169.254.169.254/x"]) await expect(ask({ delivery: { mode: "webhook", url: to, secret: secret(1) } })).rejects.toMatchObject({ data: { reason: "connection_refused" } });
    await expect(ask({ delivery: { mode: "webhook", url: "http://agent.example.com/", secret: secret(1) } })).rejects.toMatchObject({ code: -32602 });
    await expect(ask({ delivery: { mode: "webhook", url, secret: "whsec_c2hvcnQ=" } })).rejects.toMatchObject({ code: -32602 });
    await expect(ask({ name: "nothing.like.it" })).rejects.toMatchObject({ code: -32023 });
    expect(posted).toHaveLength(asked);
    expect(await t.run((ctx) => ctx.db.query("subscriptions").collect())).toEqual([]);
  });
});
