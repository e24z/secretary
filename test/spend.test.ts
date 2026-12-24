// What a session costs comes from pi, at pi's own price for the model, though the calls go to our inference endpoint.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { SessionStats } from "@earendil-works/pi-coding-agent";
import { fakeModel } from "./fixtures/model";
import { runAgent } from "../workspace/agent";

it("reports pi's tokens and cost after a turn", async () => {
  const { server, url } = await fakeModel(() => ({ usage: { input_tokens: 200_000, output_tokens: 10_000, total_tokens: 210_000,
    input_tokens_details: { cached_tokens: 100_000 }, output_tokens_details: { reasoning_tokens: 0 } } }));
  process.env.INFERENCE_BASE_URL = url;
  process.env.INFERENCE_API_KEY = "test";
  const seen: SessionStats[] = [];
  try {
    await runAgent({ model: "gpt-6.2-sol", reasoning: "low", prompt: "hello", tools: [], cwd: mkdtempSync(join(tmpdir(), "spend-")),
      next: async () => "end", spent: (s) => seen.push(s) }, () => false);
  } finally { server.close(); }
  expect(seen).toHaveLength(1);
  expect(seen[0].tokens).toMatchObject({ input: 100_000, cacheRead: 100_000, output: 10_000 });
  expect(seen[0].cost).toBeCloseTo(0.2 + 0.01 + 0.1); // $2, $0.10 and $10 a million
}, 30_000);
