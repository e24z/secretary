// What a ChatGPT plan has room for, what a limit looks like, and what the machine with the Codex login sends.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { limitOf, probe, windowsOf, type Window } from "../convex/shared/limit";
import { low } from "../convex/shared/quota";
import { fromAuth } from "../src/plan";
import { fakeModel } from "./fixtures/model";

const now = Date.UTC(2026, 11, 26, 12);

describe("what is left of a ChatGPT plan to the applicant", () => {
  it("is the last 20% of each window, or what they say, until that window starts again", () => {
    const is = (windows: Window[], keep = 20, when = now) => low(windows, keep, when).map((w) => w.minutes / 60);
    const w = (hours: number, used: number): Window => ({ used, minutes: hours * 60, resetsAt: now + 3_600_000 });
    expect([is([w(5, 79), w(168, 79)]), is([w(5, 80), w(168, 10)]), is([w(5, 0), w(168, 95)])]).toEqual([[], [5], [168]]);
    expect([is([w(5, 60)], 40), is([w(5, 99)], 0), is([w(5, 0)], 100)]).toEqual([[5], [], [5]]);
    expect(is([w(5, 100)], 20, now + 3_600_000)).toEqual([]);
  });
});

describe("a limit of the model's account", () => {
  it("is told from a busy model, with its end if that is given", () => {
    expect(limitOf({ type: "rate_limit_error", code: "rate_limit_exceeded" })).toBeNull();
    expect(limitOf({ type: "insufficient_quota" })).toEqual({ kind: "money" });
    expect(limitOf({ code: "subscription_sharing_usage_limit_exceeded" })).toEqual({ kind: "usage" });
    expect(limitOf({ type: "usage_limit_reached", resets_at: 1_798_322_280 })).toEqual({ kind: "usage", resetsAt: 1_798_322_280_000 });
    expect(limitOf({ code: "model_cooldown", reset_seconds: 60 })!.resetsAt).toBeGreaterThan(Date.now() + 50_000);
  });

  it("is seen when it comes after the answer has started, and asked for with nothing a plan refuses", async () => {
    let body: any;
    const server = createServer((req, res) => { let s = ""; req.on("data", (d) => (s += d)).on("end", () => { body = JSON.parse(s);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: {"type":"response.created"}\n\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded" } } })}\n\n`); }); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    expect(await probe(`http://127.0.0.1:${(server.address() as { port: number }).port}`, "m")).toEqual({ kind: "usage" });
    server.close();
    expect(body).toEqual({ model: "m", input: [{ role: "user", content: "hi" }], store: false, stream: true });
    const fake = await fakeModel(() => ({}));
    expect(await probe(fake.url, "m")).toBeNull();
    fake.server.close();
  });
});

describe("what the model says is used of a plan", () => {
  // As it came with a real answer to a Codex login, on 26 December 2026.
  const real = { "x-codex-primary-over-secondary-limit-percent": "0", "x-codex-primary-reset-after-seconds": "18000", "x-codex-primary-reset-at": "1798328162", "x-codex-primary-used-percent": "0", "x-codex-primary-window-minutes": "300",
    "x-codex-secondary-reset-after-seconds": "544209", "x-codex-secondary-reset-at": "1798854371", "x-codex-secondary-used-percent": "1", "x-codex-secondary-window-minutes": "10080" };
  it("is read from its headers, whichever windows the plan has", () => {
    const windows = [{ used: 0, minutes: 300, resetsAt: 1_798_328_162_000 }, { used: 1, minutes: 10080, resetsAt: 1_798_854_371_000 }];
    expect(windowsOf(new Headers(real))).toEqual(windows);
    expect(windowsOf(new Headers(Object.entries(real).filter(([k]) => !k.includes("primary"))))).toEqual(windows.slice(1));
    expect(windowsOf(new Headers({ "x-codex-primary-used-percent": "", "x-codex-primary-window-minutes": "300" }))).toEqual([]);
    expect(windowsOf(new Headers())).toEqual([]);
  });
});

describe("the login Codex keeps", () => {
  it("is sent by Node alone, from any folder, with the key, renewed by Codex when it is about to end", async () => {
    const home = mkdtempSync(join(tmpdir(), "quota-")), got: { key?: string; body: object }[] = [];
    const server = createServer((req, res) => { let s = ""; req.on("data", (d) => (s += d)).on("end", () => { got.push({ key: req.headers.authorization, body: JSON.parse(s) }); res.end("saved\n"); }); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    mkdirSync(join(home, ".config", "secretary"), { recursive: true });
    const soon = Math.floor(Date.now() / 1000) + 600, later = soon + 86_400, auth = join(home, ".codex", "auth.json");
    const jwt = (exp: number) => `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.x`;
    const kept = (exp: number) => JSON.stringify({ tokens: { access_token: jwt(exp), refresh_token: "renews-it", account_id: "acc" } });
    mkdirSync(join(home, ".codex")); writeFileSync(auth, kept(soon));
    // Codex, which renews its login when asked for its account so.
    writeFileSync(join(home, "codex"), `#!${process.execPath}\nrequire("readline").createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l);
      if (m.method === "account/read" && m.params.refreshToken && process.argv[2] === "app-server") require("fs").writeFileSync(${JSON.stringify(auth)}, ${JSON.stringify(kept(later))});
      if (m.id) console.log(JSON.stringify({ id: m.id, result: {} })); });\n`, { mode: 0o755 });
    writeFileSync(join(home, ".config", "secretary", "plan.json"),
      JSON.stringify({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/plan`, key: "k", env: { PATH: `${home}:/usr/bin:/bin` } }));
    const send = async () => {
      const child = spawn(process.execPath, [new URL("../src/plan.ts", import.meta.url).pathname, "send"], { cwd: home, env: { HOME: home }, stdio: ["ignore", "ignore", "pipe"] });
      let err = ""; child.stderr.on("data", (d) => (err += d));
      return { code: await new Promise((ok) => child.on("close", ok)), err };
    };
    expect((await send()).code).toBe(0);
    expect(got.splice(0)).toEqual([{ key: "Bearer k", body: { login: { access: jwt(later), account: "acc", until: later * 1000 } } }]);
    writeFileSync(auth, '{"tokens": secret-token'); // no token is ever said
    const broken = await send();
    expect(broken.code).toBe(1);
    expect(broken.err).not.toContain("secret-token");
    expect(got).toEqual([]);
    server.close();
    expect(readFileSync(new URL("../src/plan.ts", import.meta.url), "utf8")).not.toContain("refresh_token"); // it is never even read
    expect(() => fromAuth({ OPENAI_API_KEY: "sk-x", tokens: null })).toThrow(/not signed in with ChatGPT/);
  });
});
