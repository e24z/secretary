// The researcher's conversation is written where the core says (PI_CODING_AGENT_SESSION_DIR), which keeps it.
import { type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { fakeModel } from "./fixtures/model";

let model: Server;
const dir = mkdtempSync(join(tmpdir(), "secretary-session-"));

beforeAll(async () => {
  const fake = await fakeModel((_, n) => ({ say: `reply ${n}` }));
  model = fake.server;
  process.env.INFERENCE_BASE_URL = fake.url;
  process.env.INFERENCE_API_KEY = "test";
  process.env.PI_CODING_AGENT_SESSION_DIR = join(dir, "sessions");
});
afterAll(() => { model?.close(); rmSync(dir, { recursive: true, force: true }); });

it("writes the researcher's conversation to a file", async () => {
  const { runAgent } = await import("../workspace/agent");
  await runAgent({ model: "fake-model", reasoning: "low", cwd: join(dir, "clone"), tools: [], prompt: "the brief", next: async () => "end" }, () => false);
  const [file, ...more] = readdirSync(join(dir, "sessions")).filter((f) => f.endsWith(".jsonl"));
  expect(more).toEqual([]);
  const conversation = readFileSync(join(dir, "sessions", file), "utf8");
  expect(conversation).toContain("the brief");
  expect(conversation).toContain("reply 1");
});

it("keeps a run's agent in memory", async () => {
  const { runAgent } = await import("../workspace/agent");
  const before = readdirSync(join(dir, "sessions")).length;
  await runAgent({ model: "fake-model", reasoning: "low", cwd: join(dir, "run"), tools: [], prompt: "fill" }, () => false);
  expect(readdirSync(join(dir, "sessions")).length).toBe(before);
});
