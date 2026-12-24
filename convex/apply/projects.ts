// The applicant's GitHub and projects. Setting: GITHUB_READ_TOKEN, the owner's fine-grained, read-only token for
// the repositories Secretary may read (Contents and Metadata). The agent gets text from them, never the token.
// Each project carries how Secretary may speak of it.
import { ConvexError, v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "../shared/functions";
import { github } from "../shared/repo";

/** Whether Secretary can read the applicant's GitHub. */
export const readsGithub = () => !!process.env.GITHUB_READ_TOKEN;

const disclosure = v.union(v.literal("name"), v.literal("describe"), v.literal("omit"));

/** Save a project, by its name: what it is, and how Secretary may speak of it. */
export const saveProject = internalMutation({
  args: { name: v.string(), summary: v.string(), disclosure, repo: v.optional(v.string()), described: v.optional(v.string()) },
  handler: async (ctx, { name, ...rest }) => {
    if (rest.disclosure === "describe" && !rest.described) throw new ConvexError("a project described without its name needs `described`: how to speak of it without naming it");
    const known = (await ctx.db.query("projects").collect()).find((p) => p.name === name);
    if (known) await ctx.db.patch("projects", known._id, rest);
    else await ctx.db.insert("projects", { name, ...rest });
  },
});

/** The applicant's projects, each with how Secretary may speak of it. */
export const projects = internalQuery({
  args: {},
  handler: async (ctx) => {
    const all = await ctx.db.query("projects").collect();
    return all.map((p) => ({ name: p.name, repo: p.repo ?? null, summary: p.summary, disclosure: p.disclosure, ...(p.described ? { described: p.described } : {}) }));
  },
});

// ---- GitHub itself. ----

function reading() {
  if (!readsGithub())
    throw new ConvexError("Secretary cannot read their GitHub: its setting GITHUB_READ_TOKEN is not set. Public repositories can be read on the web.");
  return { authorization: `Bearer ${process.env.GITHUB_READ_TOKEN}` };
}

/** The repositories the token reaches, the latest pushed first. */
export const repositories = internalAction({
  args: {},
  handler: async (): Promise<object> => {
    const all = await github<{ full_name: string; private: boolean; description: string | null; language: string | null; pushed_at: string; stargazers_count: number; html_url: string }[]>(
      "/user/repos?per_page=100&sort=pushed", reading());
    return { repositories: all.map((x) => ({ repo: x.full_name, private: x.private, description: x.description, language: x.language, pushed: x.pushed_at.slice(0, 10), stars: x.stargazers_count, url: x.html_url })) };
  },
});

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}\n[… ${s.length - n} more characters]` : s);
const decoded = (base64: string) => new TextDecoder().decode(Uint8Array.from(atob(base64.replace(/\s/gu, "")), (c) => c.charCodeAt(0)));

/** A repository at a glance (README, languages, top-level files, recent commits), or one file or folder in it. */
export const read = internalAction({
  args: { repo: v.string(), path: v.optional(v.string()) },
  handler: async (_ctx, { repo, path }): Promise<object> => {
    if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw new ConvexError("repo is owner/name");
    const { authorization } = reading(), get = <T>(p: string) => github<T>(p, { authorization });
    const at = (p: string) => `/repos/${repo}/contents/${p.split("/").map(encodeURIComponent).join("/")}`;
    const named = (e: { type: string; name: string }) => `${e.type === "dir" ? "dir " : ""}${e.name}`;
    if (path) {
      const c = await get<{ type: string; name: string }[] | { content?: string }>(at(path.replace(/^\/+/u, "")));
      return Array.isArray(c) ? { path, entries: c.map(named) } : { path, text: cut(decoded(c.content ?? ""), 30_000) };
    }
    const [readme, languages, root, commits] = await Promise.all([
      get<{ content: string }>(`/repos/${repo}/readme`).then((r) => cut(decoded(r.content), 20_000), () => null),
      get<Record<string, number>>(`/repos/${repo}/languages`),
      get<{ type: string; name: string }[]>(at("")).catch(() => []),
      get<{ commit: { message: string; author: { date: string } | null } }[]>(`/repos/${repo}/commits?per_page=30`).catch(() => []),
    ]);
    const total = Object.values(languages).reduce((a, b) => a + b, 0) || 1;
    return { repo, readme, languages: Object.fromEntries(Object.entries(languages).map(([k, n]) => [k, `${Math.round((100 * n) / total)}%`])), files: root.map(named),
      recentCommits: commits.map((c) => `${c.commit.author?.date.slice(0, 10) ?? ""} ${c.commit.message.split("\n")[0]}`) };
  },
});
