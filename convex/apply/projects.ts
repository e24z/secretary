// What the applicant has made, each with how Secretary may speak of it. Their agent reads their GitHub itself (mcp.ts).
import { ConvexError, v } from "convex/values";
import { internalMutation, internalQuery } from "../shared/functions";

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
