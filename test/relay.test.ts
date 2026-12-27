// The relay a box's model calls go through on a ChatGPT plan (src/relay.ts).
import { createServer, type Server } from "node:http";
import { expect, it } from "vitest";
import { relay } from "../src/relay";

const listen = async (s: Server) => { await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok)); return `http://127.0.0.1:${(s.address() as { port: number }).port}`; };

it("passes on model calls alone, as they come, with a token it never shows and replaces in time", async () => {
  const got: { url?: string; auth?: string; cookie?: string; body: string }[] = [];
  let refused = "", finish = () => {};
  const model = createServer((req, res) => { let body = ""; req.on("data", (d) => (body += d)).on("end", () => {
    got.push({ url: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, body });
    if (req.headers.authorization === refused) { res.writeHead(401).end(); return; }
    res.writeHead(200, { "content-type": "text/event-stream", "x-account": "private" }).write("data: 1\n\n");
    finish = () => res.end("data: 2\n\n");
  }); });
  const base = await listen(model);
  let n = 0, lasts = 3_600_000;
  const r = relay("s", async () => ({ base, headers: { authorization: `Bearer t${++n}` }, until: Date.now() + lasts })), at = await listen(r);
  const call = (path = "/s/responses", method = "POST") => fetch(at + path, { method, headers: { authorization: "Bearer theirs", cookie: "c" }, ...(method === "POST" ? { body: "{}" } : {}) });
  try {
    for (const [path, method] of [["/responses", "POST"], ["/x/responses", "POST"], ["/s/../wham/usage", "POST"], ["/s/responses/../../me", "POST"], ["/s/responses?x", "POST"], ["/s/responses", "GET"]]) expect((await call(path, method)).status, path).toBe(404);
    expect(got).toEqual([]);

    const res = await call(), reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 1\n\n"); // before the model is done
    finish();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: 2\n\n");
    expect(res.headers.get("x-account")).toBeNull();
    expect(got.splice(0)).toEqual([{ url: "/responses", auth: "Bearer t1", cookie: undefined, body: "{}" }]);

    refused = "Bearer t1"; lasts = 60_000; // OpenAI stopped taking it early, and the next is about to end
    const again = async () => { const x = await call(); finish(); await x.text(); };
    await again(); await again();
    expect(got.map((g) => g.auth)).toEqual(["Bearer t1", "Bearer t2", "Bearer t3"]);
  } finally { r.close(); model.close(); }
});

it("says it has no model rather than stopping, and asks again next time", async () => {
  let there = false;
  const model = createServer((_, res) => res.end("ok")), base = await listen(model);
  const r = relay("s", async () => { if (!there) throw new Error("away"); return { base, headers: {}, until: Date.now() + 3_600_000 }; }), at = await listen(r);
  expect((await fetch(`${at}/s/responses`, { method: "POST", body: "{}" })).status).toBe(503);
  there = true;
  expect(await (await fetch(`${at}/s/responses`, { method: "POST", body: "{}" })).text()).toBe("ok");
  r.close(); model.close();
});
