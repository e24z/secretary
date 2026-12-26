// Sign in with ChatGPT, for the owner: `npm run signin` prints the address to open, and waits for the browser to come back.
//
// ChatGPT sends the browser to 127.0.0.1:1455, on the computer the browser is on. If that is this one, the rest happens by itself. If this
// runs elsewhere, such as an agent's own machine, the browser shows a page that can't be reached, and the address in its bar is what is needed:
// `npm run signin -- '<that address>'`. Its code works once, only for this copy (convex/shared/chatgpt.ts).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

const convex = (name: string, args: object = {}) => JSON.parse(execFileSync("npx", ["convex", "run", name, JSON.stringify(args)], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));

function finish(callback: string) {
  const config: Record<string, { model: string }> = JSON.parse(readFileSync(new URL("../workspace/config.json", import.meta.url), "utf8"));
  const { notOnThisPlan } = convex("shared/chatgpt:finish", { callback, models: [...new Set(Object.values(config).map((c) => c.model))] });
  console.log("Signed in. Secretary's model calls now use this ChatGPT plan.");
  if (notOnThisPlan.length) console.log(`This plan does not list ${notOnThisPlan.join(" or ")}. Choose others in workspace/config.json, push to main, and set TESTDATA_MODEL.`);
}

const given = process.argv[2];
if (given) finish(given);
else {
  const { url } = convex("shared/chatgpt:begin");
  const server = createServer((req, res) => {
    if (!req.url?.startsWith("/auth/callback?")) { res.writeHead(404).end(); return; }
    let said = "Signed in. You can close this page.";
    try { finish(`http://127.0.0.1:1455${req.url}`); } catch { said = "That did not work. The terminal says why."; process.exitCode = 1; }
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(said, () => { server.close(); server.closeAllConnections(); });
  });
  server.on("error", () => console.log("Nothing can listen on port 1455 here, so finish by hand, as below."));
  server.listen(1455, "127.0.0.1");
  console.log(`Open this address and press Allow. It lets Secretary use your ChatGPT plan, also in the background, for applications and for research if that is on:\n\n${url}\n\n` +
    "If the browser is on another computer, it ends at a page that can't be reached. Copy the whole address from its bar, and run:\n  npm run signin -- '<the address>'");
}
