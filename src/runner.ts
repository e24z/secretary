// The runner. Does one survey or fill, in its Modal sandbox (convex/shared/boxes.ts, src/start.sh).
//
// It holds the run's secret; the researcher's code never does. Its part of every run:
//   1. fetch the run's spec (its version of the researcher's side is already here, as workspace/);
//   2. open the form in Chrome, and record the browser, its network requests and every line the code prints;
//   3. for a fill, read every question on the untouched form (the checker's baseline);
//   4. run workspace/run.ts, as its own user (src/box.ts), with a time limit: the survey or fill itself;
//   5. hold the output to the contract; for a fill, stop recording and check;
//   6. upload the log, the network log, the recording and the code's own files, and report;
//   7. for an applicant's fill, keep the browser open while the applicant reviews it.
// A failure in steps 4-5 is the researcher's side's (a failed survey or fill), unless the model's account has run out of
// money (modelUnpaid); anywhere else, the core's.

import { createInterface } from "node:readline";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { chromium, type Page } from "playwright-core";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { observationProblems, type Packet, type Question } from "../convex/shared/types";
import { RequestLog } from "./requests";
import { check, runReaders, type Read } from "./checker";
import { asAgent } from "./box";
import { record, send } from "./record";
import { waitForDeadline } from "./reactive";

const WORK = process.env.WORK ?? "/work";
const CDP = process.env.CDP_URL ?? "http://127.0.0.1:9222";
const LIMIT_MS = Number(process.env.RUN_LIMIT_MIN ?? 30) * 60_000;
const run = { id: process.env.RUN_ID as Id<"runs">, secret: process.env.RUN_SECRET! };
const convex = new ConvexHttpClient(process.env.CONVEX_URL!);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Spec { kind: "survey" | "fill"; version: string; url: string; questions?: Question[];
  packet?: Packet; files: Record<string, { name: string; url: string }>; review: boolean }

/** Add a file to the run. Files are only ever added, never removed. */
async function upload(name: string, data: Buffer | string, type = "application/octet-stream") {
  const storageId = await send(await convex.mutation(api.shared.runs.uploadUrl, run), data, type);
  await convex.mutation(api.shared.runs.addFile, { ...run, name, storageId });
}

// What the code says its model calls used ({"spent": {...}} lines, workspace/run.ts), added up by model.
type Spent = { model: string; input: number; cached: number; output: number; usd: number };
const spent = new Map<string, Spent>();
function count(s?: Spent) {
  if (typeof s?.model !== "string") return;
  const t = spent.get(s.model) ?? { model: s.model, input: 0, cached: 0, output: 0, usd: 0 };
  for (const k of ["input", "cached", "output", "usd"] as const) t[k] += Number(s[k]) || 0;
  spent.set(s.model, t);
}

/** Run the version's code for this survey or fill. Resolves with its output, or throws its failure. */
async function runResearcherCode(spec: Spec, log: (e: object) => void): Promise<any> {
  const home = join(WORK, "agent");
  await mkdir(join(home, ".tmp"), { recursive: true });
  await mkdir(join(home, "out"), { recursive: true });
  const files: Record<string, string> = {};
  for (const [key, f] of Object.entries(spec.files)) {
    files[key] = join(home, "files", f.name);
    await mkdir(join(home, "files"), { recursive: true });
    await writeFile(files[key], Buffer.from(await (await fetch(f.url)).arrayBuffer()));
  }
  await writeFile(join(home, "job.json"), JSON.stringify({ role: spec.kind, url: spec.url, questions: spec.questions, packet: spec.packet, files }, null, 1));
  const child = asAgent("/app/workspace/run.ts", home, {
    ROLE: spec.kind, JOB: join(home, "job.json"), OUT: join(home, "result.json"), FILES_OUT: join(home, "out"), CDP_URL: CDP,
  });
  createInterface({ input: child.stdout! }).on("line", (line) => { try { const out = JSON.parse(line); log({ out }); count(out?.spent); } catch { log({ out: line }); } });
  createInterface({ input: child.stderr! }).on("line", (line) => log({ err: line }));
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, LIMIT_MS);
  const code = await new Promise<number | null>((ok) => child.on("close", ok));
  clearTimeout(timer);
  for (const name of await readdir(join(home, "out")).catch(() => [])) await upload(`out/${name}`, await readFile(join(home, "out", name)));
  if (timedOut) throw new Error(`timed out after ${LIMIT_MS / 60_000} minutes`);
  if (code !== 0) throw new Error(`run.ts exited with ${code}`);
  if (!existsSync(join(home, "result.json"))) throw new Error("run.ts wrote no result.json");
  return JSON.parse(await readFile(join(home, "result.json"), "utf8"));
}

/** The model this version uses for a survey or a fill; nothing if its config cannot be read, which is the version's own failure. */
const modelOf = (kind: Spec["kind"]) => readFile("/app/workspace/config.json", "utf8").then((c) => String(JSON.parse(c)[kind].model)).catch(() => "");

/** Why the model's account will not pay for a call, or null if it will (or if that cannot be told). The runner asks the model
 * itself, so a version cannot excuse its own failure. Such a run says nothing about the version: it is the core's failure. */
export async function modelUnpaid(base: string, model: string): Promise<string | null> {
  try {
    const r = await fetch(`${base}/responses`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "hi", max_output_tokens: 16 }), signal: AbortSignal.timeout(20_000) });
    if (r.status !== 429) return null;
    const { error } = (await r.json()) as { error?: { type?: string; code?: string } };
    const why = `${error?.type} ${error?.code}`;
    if (/usage_limit|model_cooldown/u.test(why)) return "the model's account has reached its usage limit"; // a ChatGPT plan's, behind the endpoint
    return /spend_limit|insufficient_quota/u.test(why) ? "the model's account has reached its spending limit" : null;
  } catch { return null; }
}

async function main() {
  const spec = (await convex.query(api.shared.runs.spec, run)) as Spec;
  await mkdir(WORK, { recursive: true });
  const logFile = createWriteStream(join(WORK, "log.jsonl"));
  const log = (e: object) => logFile.write(JSON.stringify({ at: Date.now(), ...e }) + "\n");
  const outcome: { error?: string; coreError?: string; observation?: { questions: unknown }; result?: object; handover?: object; closed?: string } = {};
  const network = new RequestLog();
  let stopRecording = async () => {};
  let page: Page | undefined;

  try {
    await network.start(CDP);
    const context = (await chromium.connectOverCDP(CDP)).contexts()[0];
    page = context.pages()[0] ?? (await context.newPage());
    stopRecording = record(join(WORK, "video.mp4"), 5);
    log({ recording: "started" }); // the video's first frame
    await page.goto(spec.url, { waitUntil: "load" });
    await sleep(2000);
    let before: Record<string, Read> = {};
    if (spec.kind === "fill") before = await runReaders(page, spec.questions ?? []);

    let out: any;
    try {
      out = await runResearcherCode(spec, log);
    } catch (e) {
      outcome.error = String((e as Error).message ?? e).slice(0, 4000);
      const unpaid = await modelUnpaid(process.env.INFERENCE_BASE_URL!, await modelOf(spec.kind));
      if (unpaid) { outcome.coreError = unpaid; delete outcome.error; }
    }
    if (!outcome.error && !outcome.coreError) {
      if (typeof out?.closed === "string") outcome.closed = out.closed;
      if (spec.kind === "survey" && !outcome.closed) {
        const problems = observationProblems(out?.questions);
        if (problems.length) outcome.error = `the observation breaks the contract: ${problems.join("; ")}`;
        else outcome.observation = { questions: out.questions };
      }
      if (spec.kind === "fill") {
        outcome.handover = out;
        await stopRecording();
        const front = context.pages().at(-1) ?? page;
        try {
          const { after, ...result } = await check(front, spec.questions ?? [], spec.packet ?? {}, before);
          outcome.result = result;
          await upload("result.json", JSON.stringify({ result, before, after, handover: out }, null, 1), "application/json");
        } catch (e) {
          outcome.error = `the checker could not read the page the fill left: ${(e as Error).message}`;
        }
      }
    }
  } catch (e) {
    outcome.coreError = String((e as Error).stack ?? e).slice(0, 4000);
  }

  await stopRecording();
  logFile.end();
  await new Promise((r) => logFile.on("close", r));
  await upload("log.jsonl", await readFile(join(WORK, "log.jsonl")), "application/x-ndjson");
  if (existsSync(join(WORK, "video.mp4"))) await upload("video.mp4", await readFile(join(WORK, "video.mp4")), "video/mp4").catch(() => {});
  await upload("network.json", JSON.stringify({ seen: network.seen }, null, 1), "application/json");
  await convex.mutation(api.shared.runs.finish, { ...run, ...outcome, spent: [...spent.values()] });

  // The applicant reviews and submits in the live view; when the review closes, so does the sandbox.
  if (spec.kind === "fill" && spec.review && !outcome.error && !outcome.coreError) {
    const watcher = new ConvexClient(process.env.CONVEX_URL!);
    try {
      await waitForDeadline((update, error) => watcher.onUpdate(api.shared.runs.reviewDeadline, run, update, error),
        () => convex.query(api.shared.runs.reviewDeadline, run));
    } finally { await watcher.close(); }
    await convex.mutation(api.shared.runs.reviewClosed, run);
  }
  network.close();
  process.exit(0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch(async (e) => {
  console.error(e);
  await convex.mutation(api.shared.runs.finish, { ...run, coreError: String((e as Error).stack ?? e).slice(0, 4000) }).catch(() => {});
  process.exit(1);
});
