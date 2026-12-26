// The model, for a box whose model calls use the owner's ChatGPT plan (convex/shared/boxes.ts). Runs as root in the box (start.sh), so the
// researcher's code can't read the token it holds. It passes on model calls and nothing else, since the token opens more than that, and only to
// someone who knows the address start.sh made up: any page Chrome opens can reach 127.0.0.1.
// The token ends while a box runs. This asks Convex for the present one, by the box's own secret.
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

export interface Access { base: string; headers: Record<string, string>; until: number }
const PASSED = ["content-type", "content-encoding", "accept", "session-id", "x-client-request-id"];

/** `ask` gives the present access. */
export function relay(secret: string, ask: () => Promise<Access>) {
  let have: Promise<Access> | undefined, until = 0;
  const access = (): Promise<Access> => {
    if (!have || until < Date.now() + 2 * 60_000) {
      until = Infinity; // those that come meanwhile wait for the same answer
      have = ask().then((a) => { until = a.until; return a; }, (e) => { have = undefined; throw e; });
    }
    return have;
  };
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== `/${secret}/responses`) { req.resume(); res.writeHead(404).end(); return; }
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks), given = Object.fromEntries(PASSED.flatMap((k) => typeof req.headers[k] === "string" ? [[k, req.headers[k] as string]] : []));
      const gone = new AbortController();
      res.on("close", () => gone.abort());
      const send = async () => { const a = await access(); return fetch(`${a.base}/responses`, { method: "POST", headers: { ...given, ...a.headers }, body, redirect: "error", signal: gone.signal }); };
      let r = await send();
      if (r.status === 401) { await r.body?.cancel(); have = undefined; r = await send(); } // replaced before its time
      res.writeHead(r.status, Object.fromEntries(["content-type", "retry-after"].flatMap((k) => r.headers.has(k) ? [[k, r.headers.get(k)!]] : [])));
      if (r.body) Readable.fromWeb(r.body as any).on("error", () => res.destroy()).pipe(res);
      else res.end();
    } catch (e) {
      console.error(`relay: ${e}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "the relay could not reach the model" } }));
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const convex = new ConvexHttpClient(process.env.CONVEX_URL!);
  relay(process.env.RELAY!, async () => {
    const a = await convex.action(api.shared.boxes.model, { box: process.env.BOX! });
    if (!a) throw new Error("no ChatGPT plan to use");
    return a;
  }).listen(8100, "127.0.0.1");
}
