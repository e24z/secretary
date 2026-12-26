// The page where the owner enters keys, from any phone or computer, so that none goes through a chat or needs a terminal. `npm run keys`
// (src/keys.ts) opens it: this copy makes a link that ends within the hour, the owner enters what is asked for, and that program moves it into this
// deployment's settings and deletes it here. Whoever has the link can only put keys in: none is ever shown again.
//
// GitHub needs no key typed. Its button registers a GitHub App of the owner's, for their copy of the repository alone
// (https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest).
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery, type ActionCtx, type QueryCtx } from "./functions";
import { randomToken, sha256 } from "./lib";
import { esc, page } from "./page";
import { REPO } from "./repo";

const HOUR = 3_600_000;
/** What can be asked for: where it comes from, and a way to see that it works. */
const KEYS: Record<string, { name: string; how: string; works?: (key: string) => Promise<Response> }> = {
  E2B_API_KEY: { name: "E2B key", how: `Runs the browsers that read and fill forms. <a href="https://console.e2b.dev" target=_blank rel=noreferrer>Open E2B</a>, sign up or in, and copy an API key.`,
    works: (key) => fetch("https://api.e2b.app/v2/sandboxes?limit=1", { headers: { "x-api-key": key } }) },
  INFERENCE_API_KEY: { name: "Model key", how: `Pays for the model, by use. For OpenAI, <a href="https://platform.openai.com/api-keys" target=_blank rel=noreferrer>create one here</a>, and set a budget there. For another provider, use its own key.`,
    works: (key) => fetch(`${process.env.INFERENCE_BASE_URL}/models`, { headers: { authorization: `Bearer ${key}` } }) },
};
export const GITHUB = "GITHUB";

const row = (ctx: QueryCtx) => ctx.db.query("setup").first();
const site = () => process.env.CONVEX_SITE_URL!;

/** A new link, which ends any before it. */
export const open = internalMutation({
  args: { wants: v.array(v.string()) },
  handler: async (ctx, { wants }): Promise<string> => {
    const unknown = wants.filter((w) => w !== GITHUB && !KEYS[w]);
    if (!wants.length || unknown.length) throw new Error(`Ask for any of ${[...Object.keys(KEYS), GITHUB].join(", ")}`);
    if (wants.includes(GITHUB) && !REPO) throw new Error("Set REPO first, to their copy of the repository: owner/name");
    const old = await row(ctx), t = randomToken();
    if (old) await ctx.db.delete("setup", old._id);
    await ctx.db.insert("setup", { link: await sha256(t), until: Date.now() + HOUR, wants, got: {}, state: randomToken() });
    return `${site()}/setup?t=${t}`;
  },
});

/** For src/keys.ts: what has been entered and not moved yet, or null once the link has ended. */
export const entered = internalQuery({ args: {}, handler: async (ctx) => { const r = await row(ctx); return r && r.until > Date.now() ? { wants: r.wants, got: r.got } : null; } });
/** It is where it belongs: forget it. */
export const moved = internalMutation({
  args: { what: v.string() },
  handler: async (ctx, { what }) => {
    const r = await row(ctx);
    if (!r) return;
    const { [what]: _, ...got } = r.got, wants = r.wants.filter((w) => w !== what);
    if (wants.length) await ctx.db.patch("setup", r._id, { got, wants });
    else await ctx.db.delete("setup", r._id);
  },
});

/** Who may use the page: whoever has the link, or, coming back from GitHub, what it was given to return. */
export const allowed = internalQuery({
  args: { t: v.optional(v.string()), state: v.optional(v.string()) },
  handler: async (ctx, { t, state }) => {
    const r = await row(ctx);
    if (!r || r.until < Date.now() || !(t ? r.link === await sha256(t) : state && r.state === state)) return null;
    return { wants: r.wants, has: Object.keys(r.got), state: r.state };
  },
});
export const enter = internalMutation({
  args: { link: v.object({ t: v.optional(v.string()), state: v.optional(v.string()) }), values: v.record(v.string(), v.string()) },
  handler: async (ctx, { link, values }): Promise<boolean> => {
    const r = await row(ctx);
    if (!r || !await ctx.runQuery(internal.shared.setup.allowed, link)) return false;
    await ctx.db.patch("setup", r._id, { got: { ...r.got, ...Object.fromEntries(Object.entries(values).filter(([k]) => r.wants.includes(k))) } });
    return true;
  },
});

export const tidy = internalMutation({
  args: {},
  handler: async (ctx) => {
    const r = await row(ctx);
    if (r && r.until < Date.now()) await ctx.db.delete("setup", r._id);
    for (const c of await ctx.db.query("codes").collect()) if (c.until < Date.now()) await ctx.db.delete("codes", c._id);
  },
});

// ---- The page ----

const plain = (text: string, status = 200) => page(`<div style="max-width:32em;margin:3em auto;padding:0 1.5em">${text}</div>`, status, true);
const ENDED = "<p>This link has ended. If you were done, go back to your agent. If not, ask it for a new one.</p>";

/** What GitHub is asked to register. The name has to be new to all of GitHub, and the owner can change it there. */
const manifest = () => ({ name: `secretary-${REPO.split("/")[0]}`.slice(0, 34), url: `https://github.com/${REPO}`, public: false,
  hook_attributes: { url: `${site()}/setup/unused`, active: false }, redirect_url: `${site()}/setup/github`, setup_url: `${site()}/setup/done`,
  default_permissions: { contents: "write", pull_requests: "write", issues: "write", statuses: "write" } });

export async function show(ctx: ActionCtx, t: string, wrong: string[] = []): Promise<Response> {
  const r = await ctx.runQuery(internal.shared.setup.allowed, { t });
  if (!r) return plain(ENDED, 404);
  const saved = "<b style='color:#060'>Saved.</b>", keys = r.wants.filter((w) => KEYS[w]);
  const fields = keys.map((k) => `<p><label><b>${KEYS[k].name}</b> ${r.has.includes(k) ? saved : ""}<br><small>${KEYS[k].how}</small><br>
    <input type=password name=${k} autocomplete=off style="width:100%;font:inherit;padding:.4em;box-sizing:border-box"></label>
    ${wrong.includes(k) ? "<br><b style='color:#a00'>That key doesn't work. Copy the whole of it.</b>" : ""}</p>`).join("");
  const mine = REPO.split("/")[0];
  const github = !r.wants.includes(GITHUB) ? "" : `<h3>GitHub ${r.has.includes(GITHUB) ? saved : ""}</h3>
    <p><small>Lets Secretary work on <b>${esc(REPO)}</b>, through an app only you own. Press Create on GitHub, then Install, choose <b>Only select repositories</b>, and pick that one.</small></p>
    <form method=post action="https://github.com/settings/apps/new?state=${esc(r.state)}"><input type=hidden name=manifest value="${esc(JSON.stringify(manifest())).replace(/'/g, "&#39;")}">
    <button style="font:inherit">Continue to GitHub</button></form><p><small>Sign in there as <b>${esc(mine)}</b>.</small></p>`;
  const left = r.wants.some((w) => !r.has.includes(w));
  return plain(`<h2>Set up your Secretary</h2><p>These go to your own copy, at <b>${esc(new URL(site()).host)}</b>, and not into the chat. This page can't show them again.</p>
    ${keys.length ? `<form method=post action="/setup?t=${esc(t)}">${fields}<button style="font:inherit">Save</button></form>` : ""}${github}
    ${left ? "" : "<p><b>That is all. You can close this page and go back to your agent.</b></p>"}`, wrong.length ? 400 : 200);
}

export async function save(ctx: ActionCtx, t: string, form: URLSearchParams): Promise<Response> {
  const r = await ctx.runQuery(internal.shared.setup.allowed, { t });
  if (!r) return plain(ENDED, 404);
  const values: Record<string, string> = {}, wrong: string[] = [];
  for (const k of r.wants.filter((w) => KEYS[w])) {
    const value = (form.get(k) ?? "").trim();
    if (!value) continue;
    // Only a refusal counts: a service that can't be reached, or has no such address, says nothing about the key.
    const refused = /\s/.test(value) || await KEYS[k].works?.(value).then((x) => x.status === 401 || x.status === 403, () => false);
    if (refused) wrong.push(k); else values[k] = value;
  }
  await ctx.runMutation(internal.shared.setup.enter, { link: { t }, values });
  return wrong.length ? show(ctx, t, wrong) : new Response(null, { status: 303, headers: { location: `/setup?t=${encodeURIComponent(t)}`, "cache-control": "no-store" } });
}

/** Back from GitHub, with a code for the app it made. Next they install it. */
export async function fromGithub(ctx: ActionCtx, q: URLSearchParams): Promise<Response> {
  const state = q.get("state") ?? "", code = q.get("code") ?? "";
  if (!state || !await ctx.runQuery(internal.shared.setup.allowed, { state })) return plain(ENDED, 404);
  const res = /^\w+$/.test(code) ? await fetch(`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json", "user-agent": "secretary" } }) : null;
  const app: any = res?.ok ? await res.json() : null;
  if (!app?.id || !app.pem || !app.slug) return plain("<p>GitHub did not finish making the app. Go back to the setup page and try again.</p>", 502);
  if (!await ctx.runMutation(internal.shared.setup.enter, { link: { state }, values: { [GITHUB]: JSON.stringify({ id: app.id, slug: app.slug, pem: app.pem }) } })) return plain(ENDED, 404);
  return new Response(null, { status: 303, headers: { location: `https://github.com/apps/${encodeURIComponent(app.slug)}/installations/new`, "cache-control": "no-store" } });
}

export const done = () => plain("<p>The app is installed. If the setup page asked for anything else, go back to it. Otherwise go back to your agent.</p>");
