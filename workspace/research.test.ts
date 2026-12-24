// Run with: node --import tsx --test workspace/research.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { compile } from "@earendil-works/pi-schema";
import { tools } from "./research";

const evaluate = tools.find((tool) => tool.name === "evaluate")!;
const request = { pr: 54, forms: ["form-a", "form-b"], repeats: 3, note: "Fix city selection" };
const validate = (args: Parameters<typeof validateToolArguments>[1]["arguments"]) => validateToolArguments(evaluate, {
  type: "toolCall", id: "test-call", name: evaluate.name, arguments: args,
});

test("evaluate forwards the registered PR arguments to the core and returns its reply", async (t) => {
  const previousUrl = process.env.CORE_URL;
  const previousToken = process.env.CORE_TOKEN;
  process.env.CORE_URL = "https://stub.invalid";
  process.env.CORE_TOKEN = "test-token";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.CORE_URL;
    else process.env.CORE_URL = previousUrl;
    if (previousToken === undefined) delete process.env.CORE_TOKEN;
    else process.env.CORE_TOKEN = previousToken;
  });
  const reply = JSON.stringify({ evaluationId: "evaluation-test" });
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(reply));
  const result = await evaluate.execute("test-call", validate(request), undefined, undefined, {} as never);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fetch.mock.calls[0].arguments, ["https://stub.invalid/evaluate", {
    method: "POST", body: JSON.stringify(request),
    headers: { authorization: "Bearer test-token", "content-type": "application/json" },
  }]);
  assert.deepEqual(result.content, [{ type: "text", text: reply }]);
});

test("evaluate's schema requires a positive integer PR and the other evaluation arguments", () => {
  const strict = compile(evaluate.parameters);
  const { pr, ...rest } = request;
  assert.equal(strict.check(request), true);
  for (const args of [{ ...rest, ref: "HEAD" }, { ...request, pr: "54" }, { ...request, pr: 0 },
    { ...request, pr: 1.5 }, { ...request, repeats: 1 }]) {
    assert.equal(strict.check(args), false);
  }
  assert.deepEqual(validate(request), request);
  assert.throws(() => validate({ ...rest, ref: "HEAD" }));
  assert.throws(() => validate({ ...request, pr: 0 }));
  assert.throws(() => validate({ ...request, repeats: 1 }));
  // Pi coerces numeric strings and truncates fractions before validating integer fields.
  assert.deepEqual(validate({ ...request, pr: "54" }), request);
  assert.deepEqual(validate({ ...request, pr: 54.5 }), request);
});
