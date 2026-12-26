// What things cost, in US dollars: OpenAI's price list (per million tokens; its own agents' library, pi, holds the same
// numbers), and Modal's and E2B's (per second a box runs). Checked 26 December 2026.
interface Rate { input: number; cached: number; written: number; output: number }
const MODELS: Record<string, { usual: Rate; long: Rate }> = { // long: a request with more than LONG input tokens
  "gpt-6-luna": { usual: { input: 0.1, cached: 0.01, written: 0.125, output: 0.5 }, long: { input: 0.2, cached: 0.02, written: 0.25, output: 0.75 } },
  "gpt-6.2-sol": { usual: { input: 2, cached: 0.1, written: 2.5, output: 10 }, long: { input: 4, cached: 0.2, written: 5, output: 15 } },
};
const LONG = 272_000;

/** One request's cost. `input` counts every input token, `cached` and `written` those read from and written to the cache. An unknown model costs NaN, so it shows. */
export function modelUsd(model: string, t: { input: number; cached?: number; written?: number; output: number }) {
  const m = Object.entries(MODELS).find(([name]) => model.startsWith(name))?.[1], r = m && (t.input > LONG ? m.long : m.usual);
  if (!r) return NaN;
  const { cached = 0, written = 0 } = t;
  return ((t.input - cached - written) * r.input + cached * r.cached + written * r.written + t.output * r.output) / 1e6;
}

/** Where boxes run (boxes.ts). E2B unless a copy says otherwise, as those from before the choice are there. */
export const onModal = () => process.env.BOXES === "modal";
/** A box: 4 GiB, and one core on Modal or two halves of one on E2B. */
export const boxUsd = (seconds: number) => seconds * (onModal() ? 0.00003942 + 4 * 0.00000667 : 2 * 0.000014 + 4 * 0.0000045);
