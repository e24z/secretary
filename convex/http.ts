// The web addresses: the owner's agent and its sign-in (apply/signin.ts), three small pages (setting up and
// letting an agent in (apply/connect.ts), uploading a document, and the review page with the live view), the addresses a research session
// uses (improve/researcher.ts), and where the Codex login and CodexBar's readings arrive (shared/quota.ts).
import { httpRouter } from "convex/server";
import { httpAction } from "./shared/functions";
import { internal } from "./_generated/api";
import { sha256 } from "./shared/lib";
import { esc, page } from "./shared/page";
import * as connect from "./apply/connect";
import { signIn } from "./apply/signin";
import { receive as plan } from "./shared/quota";
import { handle as researcher } from "./improve/researcher";

const http = httpRouter();

signIn.registerRoutes(http); // /mcp, /mcp/oauth/... and the two addresses under /.well-known that describe them

http.route({ path: "/connect", method: "GET", handler: httpAction(connect.get) });
http.route({ path: "/connect", method: "POST", handler: httpAction(connect.post) });
http.route({ path: "/connect/github", method: "GET", handler: httpAction(connect.fromGithub) });
http.route({ path: "/connect/installed", method: "GET", handler: httpAction(connect.installed) });
http.route({ path: "/connect/state", method: "GET", handler: httpAction(connect.state) });

http.route({ path: "/upload", method: "GET", handler: httpAction(async (_, req) => {
  const t = new URL(req.url).searchParams.get("t") ?? "";
  return page(`<div style="padding:2em"><h2>Upload your document</h2>
    <form method=post enctype="multipart/form-data" action="/upload?t=${esc(t)}"><input type=file name=file required> <button>Upload</button></form></div>`);
}) });

http.route({ path: "/upload", method: "POST", handler: httpAction(async (ctx, req) => {
  const t = new URL(req.url).searchParams.get("t") ?? "";
  const file = (await req.formData()).get("file");
  if (!(file instanceof Blob)) return page("<p>No file.</p>", 400);
  const bytes = await file.arrayBuffer();
  const storageId = await ctx.storage.store(new Blob([bytes], { type: file.type }));
  const ok = await ctx.runMutation(internal.shared.runs.attachDocument, { t, storageId, sha256: await sha256(bytes) });
  if (!ok) await ctx.storage.delete(storageId); // not a run's file: an upload to a dead link
  return page(ok ? "<p style='padding:2em'>Saved. You can close this page.</p>" : "<p>This link is not valid.</p>", ok ? 200 : 404);
}) });

http.route({ path: "/review", method: "GET", handler: httpAction(async (ctx, req) => {
  const t = new URL(req.url).searchParams.get("t") ?? "";
  const r = await ctx.runQuery(internal.shared.runs.byReviewToken, { t });
  if (!r?.liveUrl) return page("<p style='padding:2em'>This review has closed. Ask Secretary to fill the form again.</p>", 404);
  const files = r.files.map((f) => `<li><b>${esc(f.question)}</b><br><a href="${esc(f.url ?? "#")}" target=_blank>${esc(f.name)}</a><br>
    <small>${f.made ? "made by Secretary" : "yours"} · <code title="${esc(f.sha256)}">${esc(f.sha256.slice(0, 12))}</code></small></li>`).join("");
  return page(`<style>
    .top{padding:.5em 1em;background:#fffbe6} .warning{font-weight:600;color:#8a4100} .phone{display:none}
    .main{display:flex;height:calc(100vh - 2.6em)} iframe{border:0;flex:1;height:100%}
    aside{width:260px;overflow:auto;padding:.8em 1em;border-left:1px solid #ddd;font-size:14px;background:#fafafa}
    aside ul{list-style:none;padding:0;margin:0} aside li{margin:0 0 1em} code{font-size:12px}
    @media (max-width:800px){.phone{display:block}.main{flex-direction:column;height:auto} iframe{height:80vh;flex:none;width:100%}
      aside{width:auto;border:0;border-bottom:1px solid #ddd;order:-1}}
  </style>
  <div class=top>Check every answer on <b>${esc(r.url)}</b>, then press the form's submit button yourself.
    ${r.checkerComplete ? "" : "<div class=warning>Secretary could not verify complete and correct filling. Review carefully and finish any unanswered fields before submitting.</div>"}
    <span class=phone>This works best on a computer. On a phone, scroll with two fingers and tap carefully.</span></div>
  <div class=main><iframe src="${esc(r.liveUrl)}"></iframe>
    <aside><b>Files in this application</b><p><small>The hash shows which version went in.</small></p><ul>${files || "<li>None</li>"}</ul></aside></div>
  <script>const ping=()=>fetch("/review/ping?t=${esc(t)}",{method:"POST"});ping();setInterval(ping,30000)</script>`);
}) });

http.route({ path: "/review/ping", method: "POST", handler: httpAction(async (ctx, req) => {
  await ctx.runMutation(internal.shared.runs.ping, { t: new URL(req.url).searchParams.get("t") ?? "" });
  return new Response(null, { status: 204 });
}) });

http.route({ path: "/plan", method: "POST", handler: plan });

for (const method of ["GET", "POST"] as const) http.route({ pathPrefix: "/research/", method, handler: researcher });

export default http;
