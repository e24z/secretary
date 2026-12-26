// The page where the owner enters keys (convex/shared/setup.ts), and what becomes of GitHub's answer (src/keys.ts).
import { generateKeyPairSync } from "node:crypto";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.hoisted(() => { process.env.REPO = "Acme/secretary"; });
import { internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { installation, settings } from "../src/keys";

const modules = import.meta.glob("../convex/**/*.*s");
beforeEach(() => { vi.stubEnv("CONVEX_SITE_URL", "https://site.test"); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string; // as GitHub gives it

async function opened(wants: string[]) {
  const t = convexTest(schema, modules), link = new URL(await t.mutation(internal.shared.setup.open, { wants })), path = link.pathname + link.search;
  const post = (form: Record<string, string>, to = path) => t.fetch(to, { method: "POST", body: new URLSearchParams(form).toString() });
  return { t, link, path, post, look: (to = path) => t.fetch(to), entered: () => t.query(internal.shared.setup.entered, {}) };
}

it("takes only what was asked for, from whoever has the link, and never shows it again", async () => {
  const { t, path, post, look, entered } = await opened(["E2B_API_KEY"]);
  vi.stubGlobal("fetch", async (_: string, o: any) => new Response("", { status: o.headers["x-api-key"] === "e2b_good" ? 200 : 401 }));
  const page = await look();
  expect([page.status, page.headers.get("content-security-policy"), page.headers.get("referrer-policy"), page.headers.get("cache-control")]).toEqual([200, "frame-ancestors 'none'", "no-referrer", "no-store"]);
  expect((await look("/setup?t=guess")).status).toBe(404);
  expect((await post({ E2B_API_KEY: "e2b_good" }, "/setup?t=guess")).status).toBe(404);
  expect(await (await post({ E2B_API_KEY: "e2b_bad" })).text()).toMatch(/doesn't work/);
  expect(await entered()).toEqual({ wants: ["E2B_API_KEY"], got: {} });
  expect((await post({ E2B_API_KEY: " e2b_good\n", MCP_KEY: "mine-now" })).status).toBe(303);
  expect(await entered()).toEqual({ wants: ["E2B_API_KEY"], got: { E2B_API_KEY: "e2b_good" } });
  const after = await (await look()).text();
  expect(after).toMatch(/Saved[\s\S]*That is all/);
  expect(after).not.toContain("e2b_good");
  await t.mutation(internal.shared.setup.moved, { what: "E2B_API_KEY" });
  expect(await t.run((ctx) => ctx.db.query("setup").collect())).toEqual([]);
  expect((await look(path)).status).toBe(404);
});

it("ends within the hour, with whatever was entered, or when there is a newer link", async () => {
  const { t, path, look, post } = await opened(["E2B_API_KEY"]);
  vi.stubGlobal("fetch", async () => new Response(""));
  const next = new URL(await t.mutation(internal.shared.setup.open, { wants: ["E2B_API_KEY"] }));
  expect((await look(path)).status).toBe(404);
  await post({ E2B_API_KEY: "k" }, next.pathname + next.search);
  vi.useFakeTimers({ now: Date.now() + 3_600_001 });
  expect((await look(next.pathname + next.search)).status).toBe(404);
  await t.mutation(internal.shared.setup.tidy, {});
  expect(await t.run((ctx) => ctx.db.query("setup").collect())).toEqual([]);
  await expect(t.mutation(internal.shared.setup.open, { wants: ["MCP_KEY"] })).rejects.toThrow(/Ask for any of/);
});

it("makes the owner's GitHub App with a button, and only for the sign-in it started", async () => {
  const { t, look, link, entered } = await opened(["GITHUB"]), html = await (await look()).text();
  const state = /settings\/apps\/new\?state=(\w+)/.exec(html)![1], quote = (s: string) => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n));
  expect(html).not.toContain(link.searchParams.get("t")!); // GitHub is not given the link itself
  const asked = JSON.parse(quote(/name=manifest value="([^"]*)"/.exec(html)![1]));
  expect(asked).toMatchObject({ public: false, redirect_url: "https://site.test/setup/github", default_permissions: { contents: "write", statuses: "write" }, hook_attributes: { active: false } });
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { calls.push(url); return Response.json({ id: 7, slug: "secretary-acme", pem }, { status: 201 }); });
  expect((await look("/setup/github?code=abc&state=other")).status).toBe(404);
  expect(calls).toEqual([]);
  const back = await look(`/setup/github?code=abc&state=${state}`);
  expect([back.status, back.headers.get("location")]).toEqual([303, "https://github.com/apps/secretary-acme/installations/new"]);
  expect(calls).toEqual(["https://api.github.com/app-manifests/abc/conversions"]);
  const app = JSON.parse((await entered())!.got.GITHUB);
  expect(app).toEqual({ id: 7, slug: "secretary-acme", pem });

  expect(await installation(app, "Acme/secretary", (async () => new Response("", { status: 404 })) as typeof fetch)).toBeNull(); // not installed yet
  expect(await installation(app, "Acme/secretary", (async () => Response.json({ id: 9 })) as typeof fetch)).toBe(9);
  const set = settings(app, 9, false);
  expect(set.map(([k]) => k)).toEqual(["RESEARCH", "RESEARCHER_APP_ID", "RESEARCHER_INSTALLATION_ID", "RESEARCHER_APP_KEY"]);
  expect(set[0][1]).toBe("off");
  expect(set[3][1]).toMatch(/^-----BEGIN PRIVATE KEY-----/);
  vi.stubEnv("RESEARCHER_APP_KEY", set[3][1]);
  const on = async () => (await t.query(internal.shared.costs.spending, {})).research.on;
  expect(await on()).toBe(true); // a copy that had the app before this setting goes on as it was
  vi.stubEnv("RESEARCH", "off");
  expect(await on()).toBe(false);
});
