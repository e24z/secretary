import { createServer } from "node:http";
import { expect, it, vi } from "vitest";

it("tells an account with no money from a busy or working model", async () => {
  vi.stubEnv("CONVEX_URL", "http://127.0.0.1:1"); // the runner has a client; nothing here uses it
  const { modelUnpaid } = await import("../src/runner");
  let answer: [number, object] = [200, {}];
  const server = createServer((_, res) => { res.writeHead(answer[0], { "content-type": "application/json" }); res.end(JSON.stringify(answer[1])); });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  expect(await modelUnpaid(base, "any-model")).toBeNull();
  answer = [429, { error: { type: "rate_limit_error", code: "rate_limit_exceeded" } }];
  expect(await modelUnpaid(base, "any-model")).toBeNull();
  answer = [429, { error: { type: "insufficient_quota", code: "api_key_spend_limit_exceeded" } }];
  expect(await modelUnpaid(base, "any-model")).toMatchObject({ kind: "money" });
  answer = [429, { error: { type: "usage_limit_reached" } }];
  expect(await modelUnpaid(base, "any-model")).toMatchObject({ kind: "usage" });
  server.close();
  expect(await modelUnpaid(base, "any-model")).toBeNull();
});
