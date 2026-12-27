// Whether the model's account has reached a limit, asked of the model itself with the smallest request there is. Plain code, for the core
// before a research session (boxes.ts) and for a box when its model calls fail (src/runner.ts, src/session.ts).
import { v } from "convex/values";

/** "usage": a ChatGPT plan's quota, which comes back by itself. "money": an API account's credits or spending cap, which its owner has to raise. */
export interface Limit { kind: "usage" | "money"; resetsAt?: number }
export const limitArg = v.object({ kind: v.union(v.literal("usage"), v.literal("money")), resetsAt: v.optional(v.number()) });

const seconds = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n > 0 ? n * 1000 : undefined;

/** The limit an error from the model speaks of, or null: a busy model is not a limit. Not every way to the model says when it resets. */
export function limitOf(error: any): Limit | null {
  const why = `${error?.type} ${error?.code}`, wait = seconds(error?.resets_in_seconds ?? error?.reset_seconds);
  if (/usage_limit|model_cooldown/u.test(why)) {
    const resetsAt = seconds(error?.resets_at) ?? (wait && Date.now() + wait);
    return { kind: "usage", ...(resetsAt ? { resetsAt } : {}) };
  }
  return /spend_limit|insufficient_quota/u.test(why) ? { kind: "money" } : null;
}

/** What is used of a ChatGPT plan, 0 to 100, in each of its windows. */
export interface Window { used: number; minutes: number; resetsAt: number }
/** Every answer to a Codex login says so in its headers, as of that moment. No other way to the model does. */
export function windowsOf(headers: Headers): Window[] {
  return ["primary", "secondary"].flatMap((which) => {
    const [used, minutes, resetsAt] = ["used-percent", "window-minutes", "reset-at"].map((k) => Number(headers.get(`x-codex-${which}-${k}`) || NaN));
    return minutes > 0 && resetsAt > 0 && used >= 0 ? [{ used: Math.min(100, used), minutes, resetsAt: resetsAt * 1000 }] : [];
  });
}

/** Ask. Null if the account will pay for a call, or if that cannot be told. The request holds only what a ChatGPT plan accepts, and
 * the plan may report its limit after the answer has started. `heard` is given what is used of the plan, if the answer says. */
export async function probe(base: string, model: string, headers: Record<string, string> = {}, heard?: (windows: Window[]) => void): Promise<Limit | null> {
  try {
    const r = await fetch(`${base}/responses`, { method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, input: [{ role: "user", content: "hi" }], store: false, stream: true }), signal: AbortSignal.timeout(20_000) });
    const windows = windowsOf(r.headers);
    if (windows.length) heard?.(windows);
    if (r.status === 429) return limitOf(((await r.json()) as { error?: object }).error);
    if (!r.ok) return null;
    for (const line of (await r.text()).split("\n")) {
      if (!line.startsWith("data: {")) continue;
      const event = JSON.parse(line.slice(6));
      if (event.type === "response.failed") return limitOf(event.response?.error);
      if (event.type === "error") return limitOf(event.error ?? event);
    }
    return null;
  } catch { return null; }
}

export const limitWords = (l: Limit) => `the model's account has reached its ${l.kind === "usage" ? "usage" : "spending"} limit`;
