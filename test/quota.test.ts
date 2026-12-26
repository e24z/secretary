// What a ChatGPT plan has room for, what a limit looks like, and what the machine with the Codex login sends.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { limitOf, probe, windowsOf, type Window } from "../convex/shared/limit";
import { explain, inDeficit, reserve, room, spare, type Reading, type Rule } from "../convex/shared/quota";
import { fromAuth } from "../src/plan";
import { fakeModel } from "./fixtures/model";

const now = Date.UTC(2026, 11, 26, 12), H = 3_600_000;
/** A window this far through, with this much used. */
const w = (hours: number, passed: number, used: number): Window => ({ used, minutes: hours * 60, resetsAt: now + hours * H * (1 - passed) });
const week = (passed: number, used: number) => w(168, passed, used);

describe("room on a ChatGPT plan", () => {
  it("counts reserve as CodexBar does: how far use is behind an even one", () => {
    expect(reserve(w(5, 0.5, 40), now)).toBeCloseTo(10); // 60% is left, but only 10% is in reserve
    expect(reserve(w(5, 0.5, 55), now)).toBeCloseTo(-5);
    expect(reserve({ ...w(5, 1, 90), resetsAt: now - 1 }, now)).toBe(0); // started again
  });

  const guess: Rule = { keep: 20, keepWeek: 0, took: () => undefined };
  const at = (windows: Window[], max = 3, rule: Rule = guess) => room({ at: now, windows }, now, max, rule);

  it("starts a session for each 10% of the 5 hours in reserve beyond the 20% it leaves, up to the applicant's number", () => {
    expect([55, 40, 30, 21, 20, 10, 0].map((u) => at([w(5, 0.5, u), week(0.5, 10)]))).toEqual([0, 0, 0, 0, 1, 2, 3]);
    expect([0, 0.2, 0.29, 0.3, 0.4].map((p) => at([w(5, p, 0), week(0.5, 10)]))).toEqual([0, 0, 0, 1, 2]); // nothing used: none for the first hour and a half
    expect([1, 0].map((max) => at([w(5, 0.5, 0), week(0.5, 10)], max))).toEqual([1, 0]);
  });

  it("leaves what the applicant chose instead, and goes by what a session took once that is known", () => {
    const by = (keep: number, took?: number) => at([w(5, 0.5, 20)], 5, { ...guess, keep, took: () => took });
    expect([0, 10, 20, 40, 100].map((keep) => by(keep))).toEqual([3, 2, 1, 0, 0]);
    expect([2, 5, 10, 11].map((took) => by(20, took))).toEqual([5, 2, 1, 0]);
  });

  it("sets nothing aside in the week, but starts only what keeps it out of deficit", () => {
    const by = (passed: number, used: number, rule = guess) => at([w(5, 0.9, 0), week(passed, used)], 3, rule);
    expect([50, 49, 48, 46, 44].map((u) => by(0.5, u))).toEqual([0, 0, 1, 2, 3]);
    expect(Array.from({ length: 169 }, (_, h) => by(h / 168, 0) > 0).indexOf(true)).toBe(4); // hours into a new week
    expect(by(0.5, 46, { ...guess, took: (m) => m > 1440 ? 5 : undefined })).toBe(0); // 4 points in reserve, and a session takes 5
  });

  it("goes further in the week, or less far, if the applicant says so", () => {
    const by = (used: number, keepWeek: number, when = 0) => room({ at: now - when, windows: [w(5, 0.9, 0), week(0.5, used)] }, now, 3, { ...guess, keepWeek });
    expect([[48, 0], [48, 10], [38, 10], [60, 0], [60, -15], [66, -15]].map(([used, k]) => by(used, k))).toEqual([1, 0, 1, 0, 2, 0]);
    expect([by(60, 0, 2 * H), by(60, -15, 2 * H)]).toEqual([0, 1]); // also by an old reading
    expect(explain({ at: now, windows: [week(0.5, 60)] }, now, 3, { ...guess, keepWeek: -15 })).toMatch(/10% in deficit\. Research may put it up to 15% in deficit, as the applicant chose, so it may run out before it resets\. 5% is spare/);
  });

  it("starts none unless every window has some to spare", () => {
    expect(at([w(5, 0.9, 0), week(0.5, 55)])).toBe(0);
    expect(at([w(5, 0.9, 80), week(0.5, 0)])).toBe(0);
    expect([50, 48, 46].map((u) => at([week(0.5, u)]))).toEqual([0, 1, 2]); // a plan may have only the week
  });

  it("allows one at a time without a recent reading, unless the week was in deficit when last read", () => {
    const old = now - 2 * H, room3 = (r: Reading | null, when = now) => room(r, when, 3, guess);
    expect([week(0.5, 52), week(0.5, 53), week(0.02, 9), week(0.04, 9)].map((x) => inDeficit(x, now))).toEqual([false, true, false, true]); // 2 points are on pace, and 3% too early to say
    expect(room3(null)).toBe(1);
    expect(room3({ at: old, windows: [w(5, 0.5, 0), week(0.5, 20)] })).toBe(1);
    const behind = week(0.5, 52.5); // an even use would catch up with it in under an hour, but nobody knows what was used since
    expect(room3({ at: old, windows: [behind] })).toBe(0);
    expect(room3({ at: old, windows: [behind] }, behind.resetsAt + 1)).toBe(1);
  });

  it("says why, in those words", () => {
    const say = (windows: Window[], rule: Rule = guess) => explain({ at: now, windows }, now, 3, rule);
    expect(say([w(5, 0.5, 20), week(0.1, 1)])).toBe("The 5-hour window is 50% through and 20% used, so 30% in reserve. Research leaves the applicant 20% in reserve. 10% is spare. "
      + "An agent takes about 10%, a guess until a few have been measured. The week is 10% through and 1% used, so 9% in reserve. Research doesn't put it in deficit. 9% is spare. "
      + "An agent takes about 2%, a guess until a few have been measured. So 1 research agent may work now. What the applicant asks for is never held back for this.");
    expect(say([w(5, 0.5, 70)], { ...guess, took: () => 6 })).toMatch(/70% used, so 20% in deficit\..* Nothing is spare\. An agent takes about 6%, going by the last ones\. So no research agent may work now\./);
    expect(explain(null, now, 3, guess)).toMatch(/1 research agent may work at a time/);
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
