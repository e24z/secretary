// Runs a question's reader the way the sealed core's checker does (../../src/checker.ts), so the surveyor
// can see its readers work before it finishes. The core's own copy is the one that scores.

import { createHash } from "node:crypto";
import type { Frame, Locator, Page } from "playwright-core";

export interface Question {
  key: string; label: string; kind: "text" | "select" | "choice" | "file"; required: boolean; multiple?: boolean;
  options?: string[]; revealedBy?: { key: string; values: string[] }; frame?: string; locator: string; reader: string;
}

export async function readFiles(loc: Locator) {
  if ((await loc.count()) === 0) throw new Error("no file input matched");
  const all = await loc.evaluateAll(async (els) => {
    const out: { name: string; bytes: number[] }[] = [];
    for (const el of els as HTMLInputElement[])
      for (const f of Array.from(el.files ?? [])) out.push({ name: f.name, bytes: Array.from(new Uint8Array(await f.arrayBuffer())) });
    return out;
  });
  return all.map((f) => ({ name: f.name, sha256: createHash("sha256").update(Buffer.from(f.bytes)).digest("hex") }));
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

export async function runReader(page: Page, q: Question): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    const where: Page | Frame | undefined = q.frame ? page.frames().find((f) => f.url().includes(q.frame!)) : page;
    if (!where) throw new Error(`no frame with url containing ${q.frame}`);
    const value = await Promise.race([new AsyncFunction("page", "readFiles", q.reader)(where, readFiles),
      new Promise((_, no) => setTimeout(() => no(new Error("reader timed out")), 5000))]);
    return value === undefined ? { ok: false, error: "reader returned nothing" } : { ok: true, value };
  } catch (e) {
    return { ok: false, error: String((e as Error).message ?? e).slice(0, 500) };
  }
}
