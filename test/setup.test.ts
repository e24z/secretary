// The page where a new owner does their part (convex/apply/connect.ts), and what the machine that sets the copy up makes of it (src/setup.ts).
import { execFile, execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "@convex-dev/mcp/test";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => { process.env.REPO = ""; }); // not made yet
import { components, internal } from "../convex/_generated/api";
import schema from "../convex/schema";
import { adopt, deviceCode, installedOn, modalToken, settings, signIn } from "../src/setup";

const modules = import.meta.glob("../convex/**/*.*s");
beforeEach(() => { vi.stubEnv("CONVEX_SITE_URL", "https://site.test"); vi.stubEnv("MCP_KEY", "mcp-key"); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string; // as GitHub gives it
const app = { id: 7, slug: "secretary-abc", pem };

function world() {
  const t = convexTest(schema, modules);
  register(t, "mcp");
  let cookie = "";
  /** A browser, which follows nothing by itself. */
  const visit = async (to: string, form?: Record<string, string>) => {
    const r = await t.fetch(to.replace("https://site.test", ""), { ...(form ? { method: "POST", body: new URLSearchParams(form).toString() } : {}), headers: { cookie } });
    cookie = r.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return { status: r.status, to: r.headers.get("location"), html: await r.text(), headers: r.headers };
  };
  /** An agent that waits for a yes. */
  const agent = async (requestId: string) => {
    const { clientId } = await t.fetch("/mcp/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Muse", redirect_uris: ["https://muse.test/back"], token_endpoint_auth_method: "none" }) }).then(async (r) => ({ clientId: (await r.json()).client_id as string }));
    await t.run((ctx) => ctx.runMutation(components.mcp.oauth.createAuthRequest, { requestId, clientId, redirectUri: "https://muse.test/back", codeChallenge: "c".repeat(43), state: "s", scopes: [], resource: "https://site.test/mcp", ttlMs: 600_000 }));
  };
  return { t, visit, agent, forget: () => { cookie = ""; }, open: (wants: string[]) => t.mutation(internal.shared.setup.open, { wants }), entered: () => t.query(internal.shared.setup.entered, {}),
    moved: (what: string) => t.mutation(internal.shared.setup.moved, { what }) };
}

describe("the page", () => {
  it("takes everything in one visit, and ends with a yes to the agent, with no code or key", async () => {
    const { t, visit, agent, open, entered, moved } = world(), link = await open(["CHATGPT", "E2B_API_KEY", "GITHUB"]);
    vi.stubGlobal("fetch", async (url: string, o: any) => String(url).includes("app-manifests") ? Response.json({ ...app, client_secret: "x" }, { status: 201 }) : new Response("", { status: o.headers["x-api-key"] === "e2b_good" ? 200 : 401 }));
    const first = await visit(link);
    expect([first.status, first.to]).toEqual([303, "/connect"]); // the token leaves the address
    expect(first.headers.get("set-cookie")).toMatch(/^__Host-setup=\w+; Path=\/; Secure; HttpOnly; SameSite=Lax/);
    const page = await visit("/connect");
    expect(["content-security-policy", "referrer-policy", "cache-control"].map((h) => page.headers.get(h))).toEqual(["frame-ancestors 'none'", "no-referrer", "no-store"]);
    expect([...page.html.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1])).toEqual(["GitHub", "E2B", "ChatGPT"]);
    expect(page.html).not.toContain(link.split("t=")[1]);

    // GitHub: the repository, then the app.
    expect(page.html).toContain("https://github.com/new?name=secretary&#38;owner=%40me&#38;visibility=private");
    const plain = page.html.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)), state = /settings\/apps\/new\?state=(\w+)/.exec(plain)![1];
    expect(JSON.parse(/name=manifest value="(\{.*?\})">/.exec(plain)![1])).toMatchObject({ public: false, redirect_url: "https://site.test/connect/github", default_permissions: { contents: "write" }, hook_attributes: { active: false } });
    expect((await visit("/connect/github?code=abc&state=other")).status).toBe(404);
    expect((await visit(`/connect/github?code=abc&state=${state}`)).to).toBe("https://github.com/apps/secretary-abc/installations/new");
    expect((await visit("/connect/installed")).to).toBe("/connect");
    expect((await visit("/connect")).html).toMatch(/Your app is made/);
    expect(JSON.parse((await entered())!.got.GITHUB)).toEqual(app); // and nothing else GitHub gave
    await t.mutation(internal.shared.setup.say, { what: "GITHUB", note: "Not installed <there>" });
    expect((await visit("/connect")).html).toContain("Not installed &#60;there&#62;");
    await moved("GITHUB");

    // A key, which is tried and never shown.
    expect((await visit("/connect", { do: "save", E2B_API_KEY: "e2b_bad" })).html).toMatch(/doesn't work/);
    expect((await entered())!.got).toEqual({});
    expect((await visit("/connect", { do: "save", E2B_API_KEY: " e2b_good\n", MCP_KEY: "mine-now" })).to).toBe("/connect");
    expect((await entered())!.got).toEqual({ E2B_API_KEY: "e2b_good" });
    expect((await visit("/connect")).html).not.toContain("e2b_good");
    await moved("E2B_API_KEY");

    // ChatGPT: a code only when asked for, and another when that one ends.
    const before = (await visit("/connect/state")).html;
    await visit("/connect", { do: "code" });
    expect((await entered())!.got).toEqual({ CHATGPT: "asked" });
    await t.mutation(internal.shared.setup.say, { what: "CHATGPT", note: JSON.stringify({ url: "https://auth.openai.com/codex/device", code: "ABCD-EFGHI" }) });
    expect((await visit("/connect/state")).html).not.toBe(before); // so the open page looks again
    expect((await visit("/connect")).html).toContain("ABCD-EFGHI");
    await t.mutation(internal.shared.setup.say, { what: "CHATGPT", again: true });
    expect((await visit("/connect")).html).toContain("Get a code");
    await moved("CHATGPT");
    expect((await visit("/connect")).html).toMatch(/class=done>GitHub<svg[\s\S]*class=done>E2B<svg[\s\S]*class=done>ChatGPT<svg[\s\S]*about to ask to connect/);

    await agent("r1");
    expect(await t.mutation(internal.shared.setup.waiting, { request: "r1" })).toBe(true);
    const asks = (await visit("/connect")).html;
    expect(asks).toMatch(/Let <mark>Muse<\/mark> use your Secretary\?[\s\S]*muse\.test/);
    expect(asks).not.toContain("name=key");
    expect((await visit("/connect", { say: "yes", request: "r1" })).to).toMatch(/^https:\/\/muse\.test\/back\?code=/);
    expect((await visit("/connect")).status).toBe(404); // over
    expect(await t.run((ctx) => ctx.db.query("setup").collect())).toEqual([]);
  });

  it("has them set Modal's limit before anything is asked of it, then gives them a link to approve", async () => {
    const { t, visit, open, entered, moved } = world();
    await visit(await open(["MODAL"]));
    const first = (await visit("/connect")).html;
    expect(first).toMatch(/Workspace budget<\/b> to <b>\$30[\s\S]*My limit is \$30/);
    expect((await entered())!.got).toEqual({});
    await visit("/connect", { do: "modal" });
    expect((await entered())!.got).toEqual({ MODAL: "asked" });
    await t.mutation(internal.shared.setup.say, { what: "MODAL", note: JSON.stringify({ url: "https://modal.com/token-flow/tf-1", code: "ABCD-1234" }) });
    expect((await visit("/connect")).html).toMatch(/href="https:\/\/modal\.com\/token-flow\/tf-1"[\s\S]*ABCD-1234/);
    await t.mutation(internal.shared.setup.say, { what: "MODAL", again: true });
    expect((await visit("/connect")).html).toContain("My limit is $30");
    await t.mutation(internal.shared.setup.say, { what: "MODAL", again: true, note: JSON.stringify({ failed: true }) }); // no link came
    expect((await visit("/connect")).html).toMatch(/could not get a link from Modal[\s\S]*My limit is \$30/);
    await visit("/connect", { do: "modal" });
    expect((await visit("/connect")).html).toContain("Getting a link");
    await moved("MODAL");
    expect((await visit("/connect")).html).toMatch(/class=done>Modal<svg/);
  });

  it("opens for someone who comes by their agent's own sign-in and gives the code, and keeps the question for the end", async () => {
    const { t, visit, agent, open, moved, forget } = world();
    await open(["E2B_API_KEY"]);
    await agent("r1");
    expect((await visit("/connect?request=r1")).html).not.toContain("E2B"); // a stranger with a request sees the question alone
    expect((await visit("/connect", { say: "yes", request: "r1" })).status).toBe(403);
    expect((await visit("/connect", { say: "yes", request: "r1", key: await t.mutation(internal.apply.signin.code, {}) })).to).toBe("/connect");
    expect((await visit("/connect")).html).toMatch(/E2B[\s\S]*Let <mark>Muse<\/mark> use/);
    await moved("E2B_API_KEY");
    vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] }); // the agent's question ended meanwhile
    expect((await visit("/connect", { say: "yes", request: "r1" })).html).toMatch(/about to ask to connect/);
    await agent("r2");
    expect((await visit("/connect?request=r2")).html).toMatch(/Let <mark>Muse<\/mark> use/); // known by now, so no second code
    forget();
    expect((await visit("/connect", { say: "yes", request: "r2" })).status).toBe(403);
  });

  it("goes on in another browser, as when GitHub or a link opens outside the app they began in", async () => {
    const { visit, open, forget } = world(), link = await open(["GITHUB"]);
    vi.stubGlobal("fetch", async () => Response.json(app, { status: 201 }));
    await visit(link);
    const state = /settings\/apps\/new\?state=(\w+)/.exec((await visit("/connect")).html)![1];
    forget();
    expect((await visit(`/connect/github?code=abc&state=${state}`)).to).toBe("https://github.com/apps/secretary-abc/installations/new");
    expect((await visit("/connect/installed")).html).toMatch(/Go back to the setup page/);
    await visit(link); // the same link, again
    expect((await visit("/connect")).html).toMatch(/Your app is made/);
  });

  it("is the plain question for a copy that is set up, with the key or a code", async () => {
    const { t, visit, agent } = world();
    for (const [id, key] of [["r1", "mcp-key"], ["r2", await t.mutation(internal.apply.signin.code, {})]]) {
      await agent(id);
      expect((await visit(`/connect?request=${id}`)).html).not.toContain("Set up");
      expect((await visit("/connect", { say: "yes", request: id, key })).to).toMatch(/^https:\/\/muse\.test\/back\?code=/);
    }
  });

  it("ends an hour after the last thing done, with whatever was entered, or when there is a newer link", async () => {
    const { t, visit, open, entered } = world(), old = await open(["INFERENCE_API_KEY"]), link = await open(["INFERENCE_API_KEY"]);
    vi.stubEnv("INFERENCE_BASE_URL", "https://api.openai.com/v1"); vi.stubGlobal("fetch", async () => new Response(""));
    expect((await visit(old)).status).toBe(404);
    await visit(link);
    expect((await visit("/connect")).html).toMatch(/Make an OpenAI key/);
    const start = Date.now(); vi.useFakeTimers({ toFake: ["Date"], now: start + 50 * 60_000 });
    await visit("/connect", { INFERENCE_API_KEY: "sk-x" });
    vi.setSystemTime(start + 100 * 60_000);
    expect((await entered())!.got).toEqual({ INFERENCE_API_KEY: "sk-x" });
    vi.setSystemTime(start + 111 * 60_000);
    expect((await visit("/connect")).status).toBe(404);
    await t.mutation(internal.shared.setup.tidy, {});
    expect(await t.run((ctx) => ctx.db.query("setup").collect())).toEqual([]);
    await expect(open(["MCP_KEY"])).rejects.toThrow(/Ask for any of/);
  });
});

describe("the machine that sets it up", () => {
  it("finds the repository the app was installed on, and leaves research off unless it was there", async () => {
    let installs: object[] = [], repos: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.endsWith("/app/installations") ? installs : url.includes("access_tokens") ? { token: "t" } : { repositories: repos.map((full_name) => ({ full_name, name: full_name.split("/")[1] })) }));
    expect(await installedOn(app)).toBeNull();
    installs = [{ id: 9 }]; repos = ["sam/jobs"];
    expect(await installedOn(app)).toEqual({ installation: 9, repo: "sam/jobs" });
    repos = ["sam/jobs", "sam/secretary"];
    expect(await installedOn(app)).toEqual({ installation: 9, repo: "sam/secretary" });
    expect(await installedOn(app, "Sam/Jobs")).toEqual({ installation: 9, repo: "sam/jobs" });
    expect(await installedOn(app, "sam/other")).toEqual({ wrong: expect.stringMatching(/not installed on sam\/other/) });
    repos = ["sam/a", "sam/b"];
    expect(await installedOn(app)).toEqual({ wrong: expect.stringMatching(/that one alone/) });

    const at = { installation: 9, repo: "sam/secretary" }, set = settings(app, at, false);
    expect(set.map(([k]) => k)).toEqual(["REPO", "RESEARCH", "RESEARCHER_APP_ID", "RESEARCHER_INSTALLATION_ID", "RESEARCHER_APP_KEY"]);
    expect(set[4][1]).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(settings(app, at, true).map(([k]) => k)).not.toContain("RESEARCH");
    const { t } = world(), on = async () => (await t.query(internal.shared.costs.spending, {})).research.on;
    vi.stubEnv("RESEARCHER_APP_KEY", set[4][1]);
    expect(await on()).toBe(true); // a copy that had the app before this setting goes on as it was
    vi.stubEnv("RESEARCH", "off");
    expect(await on()).toBe(false);
  });

  it("puts this code in an empty repository, and leaves one with something in it alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "adopt-")), git = (at: string, ...a: string[]) => execFileSync("git", ["-C", at, "-c", "user.name=a", "-c", "user.email=a@example.com", ...a], { encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "--bare", join(dir, "sam", "secretary.git")]);
    const here = join(dir, "here");
    execFileSync("git", ["init", "-q", here]);
    git(here, "commit", "-q", "--allow-empty", "-m", "one"); git(here, "remote", "add", "origin", "https://github.com/e24z/secretary");
    const server = `file://${dir}`;
    expect(adopt("sam/secretary", here, server)).toBe(true);
    expect(git(join(dir, "sam", "secretary.git"), "rev-parse", "main")).toBe(git(here, "rev-parse", "HEAD"));
    expect(git(here, "remote", "get-url", "upstream")).toBe("https://github.com/e24z/secretary");
    git(here, "commit", "-q", "--allow-empty", "-m", "two");
    expect(adopt("sam/secretary", here, server)).toBe(false);
    expect(git(join(dir, "sam", "secretary.git"), "rev-parse", "main")).not.toBe(git(here, "rev-parse", "HEAD"));
  });

  it("gets a token by Modal's own program, and leaves it nowhere on the machine", async () => {
    // As modal 1.5.0 prints it, against a stand-in for Modal.
    const dir = mkdtempSync(join(tmpdir(), "modal-test-")), program = join(dir, "modal"), url = `https://modal.com/token-flow/tf-${"A".repeat(90)}`;
    const says = (end: string) => { writeFileSync(program, `#!/bin/sh\necho "$MODAL_CONFIG_PATH" > ${dir}/where\necho "Was not able to launch web browser\nPlease go to this URL manually and complete the flow:\n\n${url}\n"\nsleep 0.2\necho "Enter this code: ABCD-1234\n"\nsleep 1.5\n${end}\n`); chmodSync(program, 0o755); };
    const shown: object[] = [];
    says(`printf '[secretary]\ntoken_id = "ak-1"\ntoken_secret = "as-1"\nactive = true\n' > "$MODAL_CONFIG_PATH"`);
    expect(await modalToken((d) => shown.push(d), [program])).toEqual({ id: "ak-1", secret: "as-1" });
    expect(shown).toEqual([{ url, code: "ABCD-1234" }]);
    expect(existsSync(readFileSync(join(dir, "where"), "utf8").trim())).toBe(false);
    says("exit 1");
    expect(await modalToken(() => {}, [program])).toBeNull();
  });

  it("passes on the code Codex prints, and says whether it was entered", async () => {
    const printed = "\nWelcome to Codex [v\x1b[90m0.180.0\x1b[0m]\n\n1. Open this link in your browser and sign in to your account\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mABCD-EFGHI\x1b[0m\n";
    const want = { url: "https://auth.openai.com/codex/device", code: "ABCD-EFGHI" };
    expect(deviceCode(printed)).toEqual(want);
    expect(deviceCode(printed.slice(0, 200))).toBeNull(); // not all of it yet
    const dir = mkdtempSync(join(tmpdir(), "codex-"));
    writeFileSync(join(dir, "said"), printed);
    vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
    for (const exit of [0, 1]) {
      writeFileSync(join(dir, "codex"), `#!/bin/sh\ncat ${join(dir, "said")}\nexit ${exit}\n`); chmodSync(join(dir, "codex"), 0o755);
      const shown: object[] = [];
      expect(await signIn((d) => shown.push(d))).toBe(exit === 0);
      expect(shown).toEqual([want]);
    }
  });

  it("goes all the way from the code to the token sent, with a Convex that prints nothing for a function that returns nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "setup-")), sent: string[] = [];
    const server = createServer((req, res) => { req.on("data", (d) => sent.push(String(d))).on("end", () => res.end("saved\n")); }).listen(0, "127.0.0.1");
    await new Promise((ok) => server.once("listening", ok));
    const jwt = `h.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 864_000 })).toString("base64url")}.s`;
    const program = (name: string, code: string) => { writeFileSync(join(dir, name), `#!${process.execPath}\nconst fs = require("fs"), dir = ${JSON.stringify(dir)}, args = process.argv.slice(2);\n${code}`); chmodSync(join(dir, name), 0o755); };
    program("npx", `
      const [, what, name, given] = args, print = (v) => console.log(JSON.stringify(v)), done = fs.existsSync(dir + "/done");
      if (what === "run") fs.appendFileSync(dir + "/ran", name + " " + (given ?? "") + "\\n");
      if (name === "shared/setup:open") print("https://site.test/connect?t=1");
      if (name === "shared/setup:entered") print({ wants: done ? [] : ["CHATGPT"], got: done ? {} : { CHATGPT: "yes" } });
      if (name === "shared/setup:moved") fs.writeFileSync(dir + "/done", "");
      if (name === "shared/quota:address") print("http://127.0.0.1:${(server.address() as AddressInfo).port}/plan");`);
    program("codex", `
      if (args[0] !== "login") process.exit(0);
      console.log("  https://auth.openai.com/codex/device\\n\\n  ABCD-EFGHI\\n");
      setTimeout(() => fs.writeFileSync(dir + "/auth.json", ${JSON.stringify(JSON.stringify({ tokens: { access_token: jwt, account_id: "acc" } }))}), 200);`);
    const { NODE_OPTIONS: _, ...env } = process.env;
    const out = await new Promise<{ failed: boolean; text: string }>((ok) => execFile(process.execPath, ["--import", "tsx", "src/setup.ts", "CHATGPT"],
      { env: { ...env, HOME: dir, CODEX_HOME: dir, PATH: `${dir}:${process.env.PATH}` }, timeout: 40_000 }, (e, stdout, stderr) => ok({ failed: !!e, text: stdout + stderr })));
    server.close();
    expect(out.text).toContain("Everything is in.");
    expect(out.failed).toBe(false);
    expect(readFileSync(join(dir, "ran"), "utf8")).toMatch(/setup:say .*ABCD-EFGHI/);
    expect(sent.map((s) => JSON.parse(s).login)).toEqual([expect.objectContaining({ access: jwt, account: "acc" })]);
  }, 60_000);
});
