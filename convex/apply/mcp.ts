// The way in: the owner's own agent (ChatGPT, a dot, Claude Code, Codex, OpenClaw) uses Secretary's tools (tools.ts)
// over MCP at /mcp, and can ask to be told when something happens (events.ts).
// Who may: signin.ts.
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { ConvexError, v } from "convex/values";
import { z } from "zod";
import { type ActionCtx, internalQuery } from "../shared/functions";
import { methods, params } from "./events";
import { problem, tools } from "./tools";

const instructions = `Secretary fills in job applications for the person you work for, "the applicant" below, up to the submit button. It never submits: they check the filled form and submit it themselves.

The order: track_application with a listing's address; when its form is read, get_questions; answer from get_profile and by asking the applicant; save_packet until nothing is missing; start_fill once they say they can review now; get_review_link, and give them the link, with a line on anything left blank or that the checker could not confirm.

Reading a form and filling one take a few minutes each. If you can subscribe to events, subscribe to application.updated and you will be told when they are done; if not, look with list_applications.

The profile is what Secretary remembers from one form to the next. Read it before asking anything, and save to it whatever the applicant tells you that will recur: contact details, right to work, education, dates, and what they are looking for. If they give you a CV, read it into the profile.

Asking: one or two things at a time, what several forms need first. Draft what you can and let them confirm; a draft counts only once they do. Ask only for required questions, and leave optional ones blank unless the profile answers them. Ask once about consents and declarations, saying what they agree to.

CVs: ask once whether they want one written for each role or their own used as it is, and save_settings. If written, make_document for each application, from what the profile holds, in the listing's words where they are true of the applicant; give them its link, and save it to the form once they approve it. To get a file from them, give them a document_upload_link.

Use only facts the applicant has given or approved. Never invent or inflate. Speak of a project only as its disclosure in list_projects allows, and ask when you don't know.`;

/** What to give an agent. Nothing in it is secret. */
export const address = internalQuery({ args: {}, returns: v.string(), handler: async () => {
  if (!process.env.MCP_KEY) throw new ConvexError("Set MCP_KEY first: openssl rand -hex 32 | tr -d '\\n' | npx convex env set MCP_KEY");
  return `${process.env.CONVEX_SITE_URL}/mcp`;
} });

/** One request from an agent signin.ts has let in, answered whole: nothing is kept between them. */
export async function serve(ctx: ActionCtx, req: Request): Promise<Response> {
  const events = methods(ctx);
  return createMcpHandler(() => {
    // Both names for the capability: OpenAI's and OpenClaw's, and the published standard's.
    const capabilities = { events: {}, extensions: { "io.modelcontextprotocol/events": {} } };
    const server = new McpServer({ name: "secretary", version: "1.0.0" }, { instructions, capabilities });
    server.server.setRequestHandler("events/list", { params: params.list }, events.list);
    server.server.setRequestHandler("events/subscribe", { params: params.subscribe }, events.subscribe);
    server.server.setRequestHandler("events/unsubscribe", { params: params.unsubscribe }, events.unsubscribe);
    for (const [name, { description, shape, reads, run }] of Object.entries(tools)) {
      server.registerTool(name, { description, inputSchema: z.object(shape), annotations: { readOnlyHint: reads } }, async (input: object) => {
        const out = await run(ctx, input).catch((e) => { throw new Error(problem(e)); });
        return { content: [{ type: "text" as const, text: typeof out === "string" ? out : JSON.stringify(out) }] };
      });
    }
    return server;
  }).fetch(req);
}
