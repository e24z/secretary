// What a ChatGPT plan has room for, what a limit looks like, and what CodexBar's events become.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { limitOf, probe } from "../convex/shared/limit";
import { reserve, room, type Window } from "../convex/shared/quota";
import { fromEvent, fromUsage } from "../src/quota";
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

  it("starts a session for each 10% of the short window, up to the applicant's number", () => {
    const at = (used: number, max = 3) => room({ at: now, windows: [w(5, 0.5, used), week(0.5, 20)] }, now, max);
    expect([55, 45, 40, 30, 20, 0].map((u) => at(u))).toEqual([0, 0, 1, 2, 3, 3]);
    expect(at(0, 1)).toBe(1);
    expect(at(0, 0)).toBe(0);
  });

  it("starts none while the week is in deficit, however much of the short window is left", () => {
    expect(room({ at: now, windows: [w(5, 0.9, 0), week(0.5, 51)] }, now, 3)).toBe(0);
  });

  it("goes by the week where that is the only window", () => {
    expect([49, 47, 45].map((u) => room({ at: now, windows: [week(0.5, u)] }, now, 3))).toEqual([0, 1, 2]);
  });

  it("allows one at a time without a recent reading, unless the week was in deficit when last read", () => {
    const old = now - 2 * H;
    expect(room(null, now, 3)).toBe(1);
    expect(room({ at: old, windows: [w(5, 0.5, 0), week(0.5, 20)] }, now, 3)).toBe(1);
    const behind = week(0.5, 50.5); // an even use would catch up with it in under an hour, but nobody knows what was used since
    expect(room({ at: old, windows: [behind] }, now, 3)).toBe(0);
    expect(room({ at: old, windows: [behind] }, behind.resetsAt + 1, 3)).toBe(1);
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

describe("what CodexBar says", () => {
  const event = { event: "usage_updated", provider: "codex", account: "someone@example.com", timestamp: "2026-12-26T12:00:00Z", usagePercent: 0.4, windowMinutes: 300,
    resetAt: "2026-12-26T14:30:00Z", secondaryUsagePercent: 0.2, secondaryWindowMinutes: 10080, secondaryResetAt: "2026-12-30T00:00:00Z" };

  const used = { at: now, windows: [{ used: 40, minutes: 300, resetsAt: now + 2.5 * H }, { used: 20, minutes: 10080, resetsAt: Date.UTC(2026, 11, 30) }] };
  const printed = { provider: "codex", source: "oauth", usage: { primary: { usedPercent: 40, windowMinutes: 300, resetsAt: event.resetAt },
    secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt: event.secondaryResetAt }, tertiary: null, updatedAt: event.timestamp, accountEmail: event.account } };

  it("becomes a reading that does not say whose it is", () => {
    expect(fromEvent(event)).toEqual(used);
    expect(fromEvent({ ...event, provider: "claude" })).toBeNull();
    expect(fromEvent({ ...event, event: "quota_low" })).toBeNull();
    expect(fromEvent({ event: "usage_updated", provider: "codex", timestamp: event.timestamp })).toBeNull();
    expect(fromUsage(printed)).toEqual(used);
    expect(fromUsage([printed])).toEqual(used);
    expect(fromUsage([{ provider: "codex", error: { message: "signed out" } }])).toBeNull();
    expect(fromUsage({ ...printed, usage: { ...printed.usage, primary: null } })?.windows).toEqual(used.windows.slice(1)); // a plan with no short window
  });

  it("is sent by Node alone, from any folder, with the key: from the app's hook, or by asking the command line", async () => {
    const home = mkdtempSync(join(tmpdir(), "quota-")), got: { key?: string; body: object }[] = [];
    const server = createServer((req, res) => { let s = ""; req.on("data", (d) => (s += d)).on("end", () => { got.push({ key: req.headers.authorization, body: JSON.parse(s) }); res.end("saved\n"); }); });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    mkdirSync(join(home, ".config", "secretary"), { recursive: true });
    const codexbar = join(home, "codexbar");
    writeFileSync(codexbar, `#!/bin/sh\necho '${JSON.stringify(printed)}'\n`, { mode: 0o755 });
    writeFileSync(join(home, ".config", "secretary", "quota.json"), JSON.stringify({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/quota`, key: "k", codexbar }));
    for (const how of ["hook", "read"]) {
      const child = spawn(process.execPath, [new URL("../src/quota.ts", import.meta.url).pathname, how], { cwd: home, env: { HOME: home }, stdio: ["pipe", "ignore", "pipe"] });
      let err = ""; child.stderr.on("data", (d) => (err += d));
      child.stdin.on("error", () => {}).end(how === "hook" ? JSON.stringify(event) : "");
      expect(await new Promise((ok) => child.on("close", ok)), err).toBe(0);
    }
    server.close();
    expect(got).toEqual([{ key: "Bearer k", body: used }, { key: "Bearer k", body: used }]);
  });
});
