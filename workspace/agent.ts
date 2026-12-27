// One agent: pi (https://pi.dev), with browser tools and whatever role tools it is given.
// Every step is printed as a JSON line on stdout; the sealed core records stdout as the run's log.
// The researcher's conversation is also written to PI_CODING_AGENT_SESSION_DIR, which the core keeps.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, ModelRuntime, SessionManager, SettingsManager, type SessionStats, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { chromium, type Browser, type Page } from "playwright-core";

export const emit = (entry: object) => { process.stdout.write(JSON.stringify({ at: Date.now(), ...entry }) + "\n"); };
const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

export function tool(name: string, description: string, parameters: object, run: (args: any) => Promise<string | { content: any[]; details: undefined }>): ToolDefinition {
  return { name, label: name, description, parameters: parameters as any,
    execute: async (_id, args) => { const out = await run(args); return typeof out === "string" ? text(out) : out; } };
}

let browser: Browser | undefined;
/** The tab in front, in Chrome's default context: the one the core opened at the form, and checks. */
export async function frontPage(): Promise<Page> {
  browser ??= await chromium.connectOverCDP(process.env.CDP_URL!);
  const context = browser.contexts()[0];
  return context.pages().at(-1) ?? context.newPage();
}

const browserTools = () => [
  tool("snapshot", "The page's URL and its accessibility (ARIA) snapshot: the quickest way to see what is on the page.", { type: "object", properties: {} },
    async () => { const page = await frontPage(); return `${page.url()}\n${await page.locator("body").ariaSnapshot({ timeout: 10_000 })}`; }),
  tool("screenshot", "A screenshot of the page.", { type: "object", properties: { fullPage: { type: "boolean" } } },
    async ({ fullPage }) => ({ content: [{ type: "image", data: (await (await frontPage()).screenshot({ fullPage: !!fullPage })).toString("base64"), mimeType: "image/png" }], details: undefined })),
  tool("playwright", "Run Playwright code: the body of an async function with `page` (the tab in front), `context` and `browser` in scope. Returns what the code returns, as JSON.",
    { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
    async ({ code }) => {
      const page = await frontPage();
      const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
      return JSON.stringify((await new AsyncFunction("page", "context", "browser", code)(page, page.context(), page.context().browser())) ?? null, null, 1);
    }),
];

export interface AgentOptions {
  model: string;
  reasoning: string; // pi's thinking level
  prompt: string;
  tools: ToolDefinition[];
  /** Resolves the run: the agent's work is over once it calls a tool that calls this. */
  cwd: string;
  skills?: string; // a folder of Agent Skills (https://agentskills.io)
  browser?: boolean;
  /** Long-lived: when a turn ends, wait for the next message instead of nudging; null to wait again, "end" to stop. */
  next?: () => Promise<string | null | "end">;
  /** Called after each model turn with what pi says the conversation has used and cost so far. */
  spent?: (stats: SessionStats) => void;
}

/** Runs the agent until `done()` is called (by a finish tool), or it stops. Returns whether it finished. */
export async function runAgent(o: AgentOptions, isDone: () => boolean): Promise<boolean> {
  const agentDir = join(o.cwd, ".pi");
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { inference: {
    baseUrl: process.env.INFERENCE_BASE_URL, apiKey: "$INFERENCE_API_KEY", api: "openai-responses",
    models: [{ id: o.model, reasoning: true, input: ["text", "image"], compat: { supportsMaxOutputTokens: false } }] } } })); // a ChatGPT plan refuses that field
  const modelRuntime = await ModelRuntime.create({ modelsPath: join(agentDir, "models.json"), authPath: join(agentDir, "auth.json") });
  const configured = modelRuntime.getModel("inference", o.model);
  if (!configured) throw new Error(`model ${o.model} is not configured`);
  const model = { ...configured, cost: modelRuntime.getModel("openai", o.model)?.cost ?? configured.cost }; // pi's own price for it

  const skills = o.skills;
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: true, maxRetries: 3 } });
  const sessionDir = o.next ? process.env.PI_CODING_AGENT_SESSION_DIR : undefined;
  const sessionManager = sessionDir ? SessionManager.create(o.cwd, sessionDir) : SessionManager.inMemory(o.cwd);
  const runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager, resourceLoaderOptions: {
      additionalSkillPaths: skills ? [skills] : [],
      noExtensions: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      skillsOverride: ({ skills: all, diagnostics }) => ({ // only this version's skills, none from elsewhere on the machine
        skills: skills ? all.filter((s) => s.filePath.startsWith(`${skills}/`)) : [],
        diagnostics: skills ? diagnostics.filter((d) => d.path?.startsWith(`${skills}/`)) : [],
      }),
    } });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model,
      thinkingLevel: o.reasoning as any, customTools: [...(o.browser ? browserTools() : []), ...o.tools] });
    return { ...created, services, diagnostics: services.diagnostics };
  }, { cwd: o.cwd, agentDir, sessionManager });
  emit({ skills: runtime.services.resourceLoader.getSkills().skills.map((s) => s.name) });

  const { spent } = o;
  if (spent) runtime.session.subscribe((event) => { if (event.type === "turn_end") spent(runtime.session.getSessionStats()); });

  runtime.session.subscribe((event) => {
    if (event.type === "tool_execution_start") emit({ tool: event.toolName, input: event.args });
    if (event.type === "tool_execution_end")
      emit({ toolDone: event.toolName, isError: event.isError, output: JSON.stringify(event.result?.content ?? null).slice(0, 4000) });
    if (event.type === "message_end" && event.message.role === "assistant") {
      const u = event.message.usage;
      if (u) emit({ spent: { model: o.model, input: u.input + u.cacheRead + u.cacheWrite, cached: u.cacheRead, output: u.output, usd: u.cost.total } });
      const said = (event.message.content as any[]).filter((c) => c.type === "text").map((c) => c.text).join("");
      if (said) emit({ say: said });
      if (event.message.stopReason === "error") emit({ modelError: event.message.errorMessage });
    }
  });

  let prompt: string | null = o.prompt;
  for (let nudges = 0; !isDone(); ) {
    if (prompt) await runtime.session.prompt(prompt);
    if (isDone()) break;
    if (o.next) {
      const n = await o.next();
      if (n === "end") break;
      prompt = n;
      if (n) emit({ woke: n });
    } else {
      if (++nudges > 2) break;
      prompt = "You have not finished yet. Carry on, and call finish when you are done.";
    }
  }
  emit({ end: isDone() ? "finished" : "stopped" });
  await runtime.dispose();
  browser?.close().catch(() => {});
  return isDone();
}

/** A finish tool: `check` returns a problem for the agent to fix, or null to accept. */
export function finishTool(description: string, parameters: object, check: (args: any) => Promise<string | null> = async () => null) {
  let value: unknown;
  let done = false;
  return {
    tool: tool("finish", description, parameters, async (args) => {
      const problem = await check(args);
      if (problem) return problem;
      value = args;
      done = true;
      return "Done. End your turn now.";
    }),
    done: () => done,
    value: () => value,
  };
}
