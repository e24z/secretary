// The one page a new owner meets (/connect). Someone already set up sees one question on it: may this agent use your Secretary? While a copy is being
// set up (shared/setup.ts) it also holds everything only they can do, with a yes to the agent at the end. They sign in to everything with GitHub or
// ChatGPT, on any phone.
//
// Who may use it: for the question alone, whoever gives MCP_KEY or a one-time code with their yes (signin.ts); for the rest, whoever came by the link
// `npm run setup` gave, or gave a code. Their browser then keeps a cookie, so the link's token leaves the address.
//
// GitHub needs no key. One button makes the repository, empty, and another registers a GitHub App of the owner's for it alone, which is how Secretary, and
// the machine that sets it up, write to it: https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest
import { internal } from "../_generated/api";
import type { ActionCtx } from "../shared/functions";
import { esc, page } from "../shared/page";
import { REPO } from "../shared/repo";
import type { Setup } from "../shared/setup";
import { answer, asking, codeIsGood } from "./signin";

const COOKIE = "__Host-setup", site = () => process.env.CONVEX_SITE_URL!;
const tokenOf = (req: Request) => new RegExp(`(?:^|; )${COOKIE}=(\\w+)`).exec(req.headers.get("cookie") ?? "")?.[1];
const session = async (ctx: ActionCtx, req: Request) => { const t = tokenOf(req), r = t ? await ctx.runQuery(internal.shared.setup.allowed, { t }) : null; return r && { ...r, t: t! }; };

// The look is that of the Secretary reel: black on white, Arial drawn a little narrow, square boxes, and one colour, for what is done or matters.
const STYLE = `.p{max-width:27em;margin:0 auto;padding:1.5em 1.25em 3em;font:16px/1.45 Arial,Helvetica,sans-serif;color:#000;overflow-wrap:break-word;-webkit-text-size-adjust:100%} .p *{box-sizing:border-box}
  .name{display:inline-block;background:#1fd1c4;padding:0 .2em .06em;font-size:1.5em;line-height:1.25;letter-spacing:-.03em;transform:scaleX(.9);transform-origin:0 0}
  h2,h3{font-weight:400;transform:scaleX(.9);transform-origin:0 0;width:111%;letter-spacing:-.02em;line-height:1.12} h2{font-size:2.1em;margin:.7em 0 .5em} h2 span{text-transform:lowercase} h3{font-size:1.45em;margin:0 0 .5em}
  p{margin:.8em 0} small{color:#6b6b6b;font-size:.875em} small b{color:#000} b{font-weight:700} a{color:#000;text-underline-offset:.15em} mark{background:#1fd1c4;color:#000;padding:0 .2em}
  .box{border:1.5px solid #000;padding:1.1em 1.1em .5em;margin:.75em 0}
  .done{display:flex;align-items:center;justify-content:space-between;border:1.5px solid #d4d4d4;height:3em;padding-left:1.1em;margin:.5em 0} .done svg{background:#1fd1c4;flex:none;width:3em;height:3em;margin:-1.5px;fill:none;stroke:#000;stroke-width:2.5}
  .done:last-of-type path{stroke-dasharray:30;animation:tick .4s .2s cubic-bezier(.22,.8,.24,1) backwards} @keyframes tick{from{stroke-dashoffset:30}} @media (prefers-reduced-motion:reduce){.done path{animation:none!important}}
  button,.b{display:inline-block;font:inherit;line-height:1.2;min-height:2.75em;padding:.7em 1.2em;margin:.2em .3em .2em 0;border:1.5px solid #000;border-radius:0;background:#000;color:#fff;text-decoration:none;cursor:pointer;-webkit-appearance:none}
  button:active,.b:active{background:#1fd1c4;border-color:#1fd1c4;color:#000} button[value=no]{background:#fff;color:#000} :focus-visible{outline:3px solid #1fd1c4;outline-offset:2px}
  input[type=password]{display:block;width:100%;height:2.9em;font:inherit;padding:0 .8em;margin:.6em 0;border:1.5px solid #6b6b6b;border-radius:0;background:#fff;color:#000}
  .code{background:#1fd1c4;font-size:1.9em;line-height:1;letter-spacing:.06em;padding:.55em .3em;text-align:center} .no{color:#b00020;font-weight:700}`;
const show = (body: string, status = 200) => page(`<style>${STYLE}</style><div class=p><div class=name>secretary</div>${body}</div>`, status, true);
const go = (to: string, t?: string) => new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer",
  ...(t ? { "set-cookie": `${COOKIE}=${t}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400` } : {}) } }); // Lax: they come back from GitHub
const ENDED = "<p>This page has ended. If you were done, go back to your agent. If not, ask it for a new link.</p>";

const may = "<p>It will be able to read your profile, answers and documents, change them, and start fills. It can't submit an application.</p>";
const yesNo = `<button name=say value=yes>Allow</button> <button name=say value=no>Don't allow</button>`;

/** The question alone. */
async function question(ctx: ActionCtx, id: string, wrong = false) {
  const r = await asking(ctx, id);
  return !r ? show("<p>This request has ended. Connect again from your agent.</p>", 404) : show(`<form method=post action="/connect">
    <h2><span>Let</span> <mark>${esc(r.name)}</mark> <span>use your Secretary?</span></h2>${may}
    <p>Say yes only if you just asked it to connect. The name is what it calls itself; you will be sent to <b>${esc(r.to)}</b>.</p>
    <input type=hidden name=request value="${esc(id)}"><input type=text name=username value=Secretary autocomplete=username hidden>
    <p><label>The one-time code from the agent that set this up, or your Secretary key<br><input type=password name=key autocomplete=current-password autofocus></label>
    ${wrong ? "<br><span class=no>That isn't the key, or a code that still works.</span><br>" : ""}<small>For a code, ask that agent to run <code>npm run connect</code>. A code works once.</small></p>
    ${yesNo}</form>`, wrong ? 403 : 200);
}

// ---- Setting up ----

const out = (url: string, text: string, button = false) => `<a ${button ? "class=b " : ""}href="${esc(url)}" target=_blank rel=noreferrer>${text}</a>`;
/** The keys, and a way to see that one works. */
const KEYS: Record<string, { title: string; how: () => string; works: (key: string) => Promise<Response> }> = {
  E2B_API_KEY: { title: "E2B", how: () => `Runs the browsers that read and fill forms. ${out("https://console.e2b.dev", "Open E2B")}, sign in with GitHub, copy an API key, and paste it here. The free Hobby plan is enough, so stay on that. E2B asks some new accounts for a one-time $5 card payment, to check they are real. It isn't a subscription, and it becomes credit you can use there, but E2B doesn't refund it. Whether to pay is up to you.`,
    works: (key) => fetch("https://api.e2b.app/v2/sandboxes?limit=1", { headers: { "x-api-key": key } }) },
  INFERENCE_API_KEY: { title: "The model", how: () => `Paid by use. ${process.env.INFERENCE_BASE_URL?.startsWith("https://api.openai.com/") ? `${out("https://platform.openai.com/api-keys", "Make an OpenAI key")}, and set a budget there.` : `A key for ${esc(new URL(process.env.INFERENCE_BASE_URL ?? "https://your-provider").host)}.`}`,
    works: (key) => fetch(`${process.env.INFERENCE_BASE_URL}/models`, { headers: { authorization: `Bearer ${key}` } }) },
};

/** What GitHub is asked to register. The name has to be new to all of GitHub; the owner can change it there. */
const manifest = (state: string) => ({ name: `secretary-${state.slice(0, 8)}`, url: "https://github.com/e24z/secretary", public: false,
  hook_attributes: { url: `${site()}/connect/unused`, active: false }, redirect_url: `${site()}/connect/github`, setup_url: `${site()}/connect/installed`,
  default_permissions: { contents: "write", pull_requests: "write", issues: "write", statuses: "write" } });

function github(r: Setup) {
  if (r.app) return `<p>Your app is made. Now ${out(`https://github.com/apps/${r.app}/installations/new`, "install it")}: choose <b>Only select repositories</b>, then ${REPO ? `<b>${esc(REPO)}</b>` : "the one you made"}.</p>`;
  const copy = REPO ? "" : `<p>1. ${out("https://github.com/new?name=secretary&owner=%40me&visibility=private", "Make the repository", true)}<br><small>Press Create repository at the bottom, and change nothing else. Then come back here.</small></p>`;
  return `<p>Your copy of Secretary lives in a private repository of yours, and works on it through an app only you own.</p>${copy}
    <form method=post action="https://github.com/settings/apps/new?state=${esc(r.state)}"><input type=hidden name=manifest value="${esc(JSON.stringify(manifest(r.state)))}">
    <p>${REPO ? "" : "2. "}<button>Make the app</button><br><small>Press Create GitHub App, then Install. Choose <b>Only select repositories</b>, and pick ${REPO ? `<b>${esc(REPO)}</b>` : "<b>secretary</b>"}.</small></p></form>`;
}

function modal(r: Setup) {
  const said = r.notes.MODAL ? JSON.parse(r.notes.MODAL) as { url?: string; code?: string } : null;
  if (said?.url) return `<p>${out(said.url, "Connect Modal", true)}</p>${said.code ? `<p>If it asks for a code:</p><p class=code>${esc(said.code)}</p>` : ""}
    <p><small>Approve it there. It is for your own copy of Secretary. If the page then says it can't reach your computer, that is fine. This page moves on by itself.</small></p>`;
  if (r.has.includes("MODAL")) return "<p>Getting a link. This can take a minute.</p>";
  const failed = said ? "<p class=no>Your agent's machine could not get a link from Modal. Tell your agent, which can see why. Then press the button again.</p>" : "";
  return `${failed}<p>Runs the browsers that read and fill forms. Modal gives you $30 of use free every month. With the limit below, Secretary stays inside that and costs you nothing here.</p>
    <p>1. ${out("https://modal.com/signup", "Open Modal", true)}<br><small>Sign in with GitHub. It needs a card on file, even though it's free. If it wants an actual payment to sign up, stop and ask your agent.</small></p>
    <p>2. ${out("https://modal.com/settings/usage", "Set the limit", true)}<br><small>Set the <b>Workspace budget</b> to <b>$30</b>. Without it, Modal charges your card for anything past the free $30. With it, Secretary stops until next month instead.</small></p>
    <form method=post action="/connect"><p>3. <button name=do value=modal>My limit is $30</button></p></form>`;
}

function chatgpt(r: Setup) {
  const said = r.notes.CHATGPT ? JSON.parse(r.notes.CHATGPT) as { url: string; code: string } : null;
  if (said) return `<p>${out(said.url, "Open ChatGPT", true)}</p><p>Sign in there, and enter this code:</p><p class=code>${esc(said.code)}</p>
    <p><small>It lasts 15 minutes. ChatGPT warns about codes from other people: this one is from Codex on your own agent's machine. This page moves on by itself.</small></p>`;
  if (r.has.includes("CHATGPT")) return "<p>Getting a code. This takes a few seconds.</p>";
  return `<p>The model runs on your ChatGPT plan (Plus or Pro), and shares its limits with your own use, also in the background.</p>
    <p><small>First, in ${out("https://chatgpt.com/", "ChatGPT")}, open Settings, then Security, and turn on device code login for Codex.</small></p>
    <form method=post action="/connect"><button name=do value=code>Get a code</button></form>`;
}

/** Changes whenever the page would. */
const version = (r: Setup) => JSON.stringify([r.wants, r.has, r.notes, r.request ?? ""]);

async function setUp(ctx: ActionCtx, r: Setup, wrong: string[] = []) {
  const title: Record<string, string> = { GITHUB: "GitHub", MODAL: "Modal", CHATGPT: "ChatGPT", ...Object.fromEntries(Object.entries(KEYS).map(([k, x]) => [k, x.title])) };
  const steps = r.wants.map((w) => {
    const note = w !== "CHATGPT" && w !== "MODAL" && r.notes[w] ? `<p class=no>${esc(r.notes[w])}</p>` : "";
    const body = w === "GITHUB" ? github(r) : w === "CHATGPT" ? chatgpt(r) : w === "MODAL" ? modal(r) : r.has.includes(w) ? "<p>Saving.</p>" : `<form method=post action="/connect"><p><label>${KEYS[w].how()}
      <input type=password name=${w} autocomplete=off></label>${wrong.includes(w) ? "<br><span class=no>That key doesn't work. Copy the whole of it.</span><br>" : ""}<button name=do value=save>Save</button></p></form>`;
    return `<section class=box><h3>${title[w]}</h3>${note}${body}</section>`;
  }).join("");
  const done = r.done.map((w) => `<div class=done>${title[w]}<svg viewBox="-6 0 36 24" role=img aria-label=Done><path d="M4 13L10 19L21 5"/></svg></div>`).join("");
  const asks = r.request ? await asking(ctx, r.request) : null;
  const last = asks ? `<section class=box><h3>Let <mark>${esc(asks.name)}</mark> use your Secretary?</h3>${may}<p>${r.wants.length ? "Do the rest first: this takes you away from the page. " : ""}You will be sent to <b>${esc(asks.to)}</b>.</p>
    <form method=post action="/connect"><input type=hidden name=request value="${esc(r.request!)}">${yesNo}</form></section>`
    : r.wants.length ? "" : "<section class=box><h3>Your agent</h3><p>That is all it needs from you. Your agent is about to ask to connect: its question appears here, or it sends you a link.</p></section>";
  return show(`<h2><span>Set up your Secretary</span></h2><p>What you enter goes to your own copy, at <b>${esc(new URL(site()).host)}</b>, not into the chat, and is never shown again.</p>${done}${steps}${last}
    <script>const v=${JSON.stringify(version(r)).replace(/</g, "\\u003c")};setInterval(async()=>{if([...document.querySelectorAll("input[type=password]")].some(i=>i.value))return;
    const r=await fetch("/connect/state").catch(()=>null);if(r&&r.ok&&await r.text()!==v)location.replace("/connect")},4000)</script>`, wrong.length ? 400 : 200);
}

// ---- The addresses ----

export async function get(ctx: ActionCtx, req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams, t = q.get("t"), request = q.get("request") ?? "";
  if (t) return await ctx.runQuery(internal.shared.setup.allowed, { t }) ? go("/connect", t) : show(ENDED, 404);
  const r = await session(ctx, req);
  if (!r) return request ? question(ctx, request) : show(ENDED, 404);
  if (request && request !== r.request && await asking(ctx, request)) { await ctx.runMutation(internal.shared.setup.waiting, { request }); r.request = request; }
  return setUp(ctx, r);
}

export async function post(ctx: ActionCtx, req: Request): Promise<Response> {
  const f = new URLSearchParams(await req.text()), id = f.get("request") ?? "", say = f.get("say"), r = await session(ctx, req);
  if (say) {
    const key = f.get("key") ?? "", known = !!r && r.request === id;
    let good = known;
    if (!known && say === "yes" && await asking(ctx, id) && await codeIsGood(ctx, key)) {
      good = true;
      const t = await ctx.runMutation(internal.shared.setup.join, { request: id });
      if (t) return go("/connect", t); // there is more to do first
    }
    const a = await answer(ctx, id, say === "yes", good || key);
    if (a === "wrong key") return question(ctx, id, true);
    if (a === "expired") return known ? setUp(ctx, r) : question(ctx, id);
    if (known) await ctx.runMutation(internal.shared.setup.answered, {});
    return go(a.go);
  }
  if (!r) return show(ENDED, 404);
  const values: Record<string, string> = {}, wrong: string[] = [];
  if (f.get("do") === "code") values.CHATGPT = "asked";
  if (f.get("do") === "modal") values.MODAL = "asked"; // they say the limit is set: nothing of theirs runs before
  for (const k of r.wants.filter((w) => KEYS[w])) {
    const value = (f.get(k) ?? "").trim();
    if (!value) continue;
    // Only a refusal counts: a service that can't be reached, or has no such address, says nothing about the key.
    const refused = /\s/.test(value) || await KEYS[k].works(value).then((x) => x.status === 401 || x.status === 403, () => false);
    if (refused) wrong.push(k); else values[k] = value;
  }
  await ctx.runMutation(internal.shared.setup.enter, { who: { t: r.t }, values });
  return wrong.length ? setUp(ctx, r, wrong) : go("/connect");
}

/** Back from GitHub, with a code for the app it made. Next they install it. */
export async function fromGithub(ctx: ActionCtx, req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams, state = q.get("state") ?? "", code = q.get("code") ?? "";
  if (!state || !await ctx.runQuery(internal.shared.setup.allowed, { state })) return show(ENDED, 404);
  const res = /^\w+$/.test(code) ? await fetch(`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json", "user-agent": "secretary" } }) : null;
  const app: any = res?.ok ? await res.json() : null;
  if (!app?.id || !app.pem || !/^[\w-]+$/.test(app.slug ?? "")) return show(`<p>GitHub did not finish making the app. <a href="/connect">Go back and try again.</a></p>`, 502);
  await ctx.runMutation(internal.shared.setup.enter, { who: { state }, values: { GITHUB: JSON.stringify({ id: app.id, slug: app.slug, pem: app.pem }) } });
  return go(`https://github.com/apps/${app.slug}/installations/new`);
}
/** Back from installing it. */
export const installed = async (ctx: ActionCtx, req: Request) => await session(ctx, req) ? go("/connect") : show("<p>The app is installed. Go back to the setup page, or to your agent.</p>");
/** What the open page asks every few seconds. */
export async function state(ctx: ActionCtx, req: Request) {
  const r = await session(ctx, req);
  return new Response(r ? version(r) : "", { status: r ? 200 : 404, headers: { "cache-control": "no-store" } });
}
