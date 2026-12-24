// The core records every request the browser makes, in every tab and context, and blocks nothing (no guard for now).
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { RequestLog } from "../src/requests";

let server: Server, browser: Browser, base = "";
const hits: string[] = [];
const PORT = 9333;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader("content-type", "text/html");
    res.end(`<form method=post action="/api/drafts/7"><input name=a><button>Save</button></form>`);
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  browser = await chromium.launch({ channel: "chrome", headless: true, args: [`--remote-debugging-port=${PORT}`] });
});
afterAll(async () => { await browser?.close(); server?.close(); });

it("records requests from every tab and context, and lets them all through", async () => {
  const log = new RequestLog();
  await log.start(`http://127.0.0.1:${PORT}`);
  const page = await browser.newPage();
  await page.goto(`${base}/form`);
  await page.evaluate((u) => fetch(u, { method: "PUT", body: "x" }), `${base}/api/drafts/1`);
  await Promise.all([page.waitForNavigation(), page.click("button")]);
  const other = await (await browser.newContext()).newPage(); // a context the agent might create
  await other.goto(`${base}/later`);
  await new Promise((r) => setTimeout(r, 300));
  log.close();

  expect(hits.filter((h) => !h.includes("favicon"))).toEqual(["GET /form", "PUT /api/drafts/1", "POST /api/drafts/7", "GET /later"]);
  expect(log.seen.map((r) => `${r.method} ${new URL(r.url).pathname}${r.navigation ? " (page)" : ""}`))
    .toEqual(expect.arrayContaining(["GET /form (page)", "PUT /api/drafts/1", "POST /api/drafts/7 (page)", "GET /later (page)"]));
  expect(log.seen.find((r) => r.method === "POST")!.postData).toBe("a=");
}, 60_000);
