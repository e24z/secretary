// The starting version of the researcher's side, run the way a box runs it: with a clean environment, through the contract.
import { createServer, type Server } from "node:http";
import { cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { check, runReaders } from "../src/checker";
import { asAgent } from "../src/box";
import { questions } from "./fixtures/form";
import { fakeModel } from "./fixtures/model";

// A scripted stand-in for the model endpoint: each request gets the next tool call, then plain "done".
const ROOT = new URL("..", import.meta.url).pathname;
const script = [
  { name: "snapshot", args: {} },
  { name: "playwright", args: { code: "await page.fill('#name', 'Test Person'); await page.selectOption('#country', 'France'); return 'filled';" } },
  { name: "bash", args: { command: "env" } },
  { name: "finish", args: { unfilled: [{ key: "cv", reason: "no document" }] } },
];
let requests: any[];
let model: Server, site: Server, browser: Browser;
const PORT = 9334;
const version = join(ROOT, ".state", "trees", `test-${process.pid}`, "workspace"); // where the core checks out a commit

beforeAll(async () => {
  const fake = await fakeModel((_, n) => ({ call: script[n - 1] }));
  model = fake.server;
  requests = fake.requests;
  site = createServer((_, res) => res.setHeader("content-type", "text/html; charset=utf-8").end(readFileSync(new URL("./fixtures/form.html", import.meta.url))));
  await new Promise<void>((ok) => site.listen(0, "127.0.0.1", ok));
  process.env.INFERENCE_BASE_URL = fake.url;
  process.env.INFERENCE_API_KEY = "sk-secret";
  process.env.RUN_SECRET = "run-secret";
  browser = await chromium.launch({ channel: "chrome", headless: true, args: [`--remote-debugging-port=${PORT}`] });
  cpSync(join(ROOT, "workspace"), version, { recursive: true });
  mkdirSync(join(version, "skills/forms"), { recursive: true });
  writeFileSync(join(version, "skills/forms/SKILL.md"), "---\nname: forms\ndescription: How to read a form. Use before filling any form.\n---\nRead the snapshot first.\n");
  writeFileSync(join(version, "config.json"), JSON.stringify({ fill: { model: "fake-model", reasoning: "low" } }));
});
afterAll(async () => { await browser?.close(); model?.close(); site?.close(); rmSync(join(version, ".."), { recursive: true, force: true }); });

it("fills through the contract, with none of the box's secrets; the checker scores it", async () => {
  const context = (await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`)).contexts()[0];
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(`http://127.0.0.1:${(site.address() as { port: number }).port}/`);
  const before = await runReaders(page, questions);

  const home = realpathSync(mkdtempSync(join(tmpdir(), "lab-")));
  mkdirSync(join(home, ".tmp"));
  writeFileSync(join(home, "job.json"), JSON.stringify({ role: "fill", url: page.url(), questions, packet: { name: "Test Person", country: "France" }, files: {} }));
  const child = asAgent(join(version, "run.ts"), home, { ROLE: "fill", JOB: join(home, "job.json"), OUT: join(home, "result.json"), FILES_OUT: home,
    CDP_URL: `http://127.0.0.1:${PORT}` });
  const log: any[] = [];
  createInterface({ input: child.stdout! }).on("line", (l) => { try { log.push(JSON.parse(l)); } catch { log.push(l); } });
  let err = "";
  child.stderr!.on("data", (d) => (err += d));
  expect(await new Promise((ok) => child.on("close", ok)), err).toBe(0);

  expect(JSON.parse(readFileSync(join(home, "result.json"), "utf8"))).toEqual({ unfilled: [{ key: "cv", reason: "no document" }] });
  expect(requests[0].tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["snapshot", "screenshot", "playwright", "finish", "bash"]));
  const first = JSON.stringify(requests[0].input); // skills are listed, not pasted
  expect(first).toContain("How to read a form. Use before filling any form.");
  expect(first).not.toContain("Read the snapshot first.");
  const shell = JSON.stringify(requests[3].input);
  expect(shell).toContain("INFERENCE_API_KEY=added-on-the-way-out");
  expect(shell).not.toMatch(/sk-secret|run-secret/);
  expect(log.filter((e) => e.tool).map((e) => e.tool)).toEqual(["snapshot", "playwright", "bash", "finish"]);

  const r = await check(page, questions, { name: "Test Person", country: "France" }, before);
  expect(r).toMatchObject({ pass: 1, matched: 1, outsideEdits: 0 });
}, 120_000);
