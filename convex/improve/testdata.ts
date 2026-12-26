"use node";
// Test data. One model call invents a person; one more answers a form's schema as them.
// Code checks the answers against the schema and asks again with the error. Both sides of an evaluation
// answer as the same person, from the same packet when their observations agree on the schema. A test fill (testfill.ts) and a
// researcher's trial use one person each.
import { createHash } from "node:crypto";
import OpenAI from "openai";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalAction, type ActionCtx } from "../shared/functions";
import { inference } from "../shared/chatgpt";
import { packetErrors, unprepared } from "../shared/packet";
import { schemaKey, type Packet, type Question } from "../shared/types";
import { evaluationStage } from "../schema";

const PROMPT = `Answer this job application form as the applicant described below.
Use a made-up name, an email at example.com, and a phone number from a range reserved for fiction (UK 07700 900000–900999, US 555-0100–0199).
Reply with JSON: {"answers": {question key: answer}, "documents": {question key: full text of the document}}.
A select or choice answer must be exactly one of the question's options (an array of options when "multiple" is true).
Answer file questions (a CV, a cover letter) in "documents" only. Answer every required question that would be shown.`;

async function pdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const lines = text.replace(/[^\x0a\x20-\x7e\xa0-\xff]/g, "?").split("\n").flatMap((l) => l.match(/.{1,95}(\s|$)|.{1,95}/g) ?? [""]);
  for (let i = 0; i < lines.length; i += 60) {
    const page = doc.addPage([595, 842]);
    lines.slice(i, i + 60).forEach((l, j) => page.drawText(l.trimEnd(), { x: 50, y: 800 - j * 12.5, size: 10, font }));
  }
  return Buffer.from(await doc.save());
}

const MODEL = () => process.env.TESTDATA_MODEL ?? "gpt-6.2-sol";

type Message = { role: "developer" | "user" | "assistant"; content: string };

/** One model call, its cost recorded as Secretary's own (shared/costs.ts). Streamed and not stored, as a ChatGPT plan requires. */
async function ask(ctx: ActionCtx, input: Message[], json = false) {
  const { base, headers } = await inference(ctx);
  const events = await new OpenAI({ baseURL: base, apiKey: "in the headers", defaultHeaders: headers }).responses.create({ model: MODEL(), input, store: false, stream: true,
    ...(json ? { text: { format: { type: "json_object" as const } } } : {}) });
  let text = "";
  for await (const e of events) {
    if (e.type === "response.output_text.delta") text += e.delta;
    if (e.type === "error") throw new Error(`the model failed: ${e.code ?? e.message}`);
    if (e.type === "response.failed" || e.type === "response.incomplete") throw new Error(`the model failed: ${e.response.error?.code ?? e.response.incomplete_details?.reason}`);
    if (e.type !== "response.completed") continue;
    const u = e.response.usage;
    if (u) await ctx.runMutation(internal.shared.costs.own, { model: MODEL(), input: u.input_tokens, cached: u.input_tokens_details?.cached_tokens ?? 0, output: u.output_tokens });
    return text;
  }
  throw new Error("the model stopped before it had answered");
}

/** An invented applicant, as a short description: the same person answers every schema of a form. */
async function makePerson(ctx: ActionCtx): Promise<string> {
  return await ask(ctx, [{ role: "user", content:
    "Invent a job applicant for testing job application forms. Write their profile in under 150 words: a made-up name, an email at example.com, a phone number from a range reserved for fiction (UK 07700 900000-900999, US 555-0100-0199), a city, work history, education, skills, work authorisation, salary expectations." }]);
}

/** A valid packet for these questions, answered as the person, and the documents' bytes by question key. */
async function makeTestData(ctx: ActionCtx, questions: Question[], person: string): Promise<{ packet: Packet; files: Record<string, Buffer> }> {
  const schema = questions.map(({ locator, reader, frame, ...q }) => q);
  const messages: Message[] = [{ role: "developer", content: `${PROMPT}\n\nAnswer as this person:\n${person}` },
    { role: "user", content: JSON.stringify(schema) }];
  for (let attempt = 0; attempt < 4; attempt++) {
    const text = await ask(ctx, messages, true);
    messages.push({ role: "assistant", content: text });
    let errors: string[];
    try {
      const { answers = {}, documents = {} } = JSON.parse(text);
      const packet: Packet = { ...answers };
      const files: Record<string, Buffer> = {};
      for (const [key, doc] of Object.entries(documents as Record<string, string>)) {
        files[key] = await pdf(String(doc));
        packet[key] = { file: `${key}.pdf`, sha256: createHash("sha256").update(files[key]).digest("hex") };
      }
      errors = [...packetErrors(questions, packet), ...unprepared(questions, packet).map((k) => `"${k}": required, not answered`)];
      if (!errors.length) return { packet, files };
    } catch (e) { errors = [`not valid JSON: ${(e as Error).message}`]; }
    messages.push({ role: "user", content: `That does not fit the form:\n${errors.join("\n")}\nReply with the whole corrected JSON.` });
  }
  throw new SchemaError("test data did not fit the form after 4 tries");
}

/** One schema answered as the person, its documents in Convex's storage. */
async function packet(ctx: ActionCtx, questions: Question[], person: string) {
  const made = await makeTestData(ctx, questions, person), files: Record<string, Id<"_storage">> = {};
  for (const [k, bytes] of Object.entries(made.files)) files[k] = await ctx.storage.store(new Blob([new Uint8Array(bytes)], { type: "application/pdf" }));
  return { answers: made.packet, files };
}

/** An evaluation's test data for one form: one invented person answers each schema the two sides read. */
export const forEvaluation = internalAction({
  args: { evaluationId: v.id("evaluations"), stage: evaluationStage, formId: v.id("forms") },
  handler: async (ctx, form): Promise<void> => {
    try {
      const schemas = await ctx.runQuery(internal.improve.evaluations.needData, { evaluationId: form.evaluationId, formId: form.formId });
      const person = await makePerson(ctx);
      const packets = await Promise.all(schemas.map(async ({ schema, questions }) => {
        try { return [{ schema, ...(await packet(ctx, questions, person)) }]; }
        catch (e) { if (e instanceof SchemaError) return []; throw e; } // the side whose survey wrote this schema fails on this form
      }));
      await ctx.runMutation(internal.improve.evaluations.prepared, { ...form, packets: packets.flat() });
    } catch (e) {
      await ctx.runMutation(internal.improve.evaluations.noData, { ...form, reason: `test data: ${e}` });
    }
  },
});

/** A test packet for one fill of these questions: the form's own if it has one, else a new one. */
async function onePacket(ctx: ActionCtx, formId: Id<"forms">, questions: Question[]): Promise<Id<"testPackets">> {
  const schema = schemaKey(questions);
  return (await ctx.runQuery(internal.improve.lab.testPacket, { formId, schema }))
    ?? (await ctx.runMutation(internal.improve.lab.saveTestPacket, { formId, schema, ...(await packet(ctx, questions, await makePerson(ctx))) }));
}

/** For a researcher's trial fill. */
export const forTrial = internalAction({
  args: { formId: v.id("forms"), questions: v.any() },
  handler: (ctx, { formId, questions }): Promise<Id<"testPackets">> => onePacket(ctx, formId, questions),
});

/** For the test fill of a form just read, which is then queued. */
export const forTestFill = internalAction({
  args: { observationId: v.id("observations") },
  handler: async (ctx, { observationId }): Promise<void> => {
    try {
      const form = await ctx.runQuery(internal.improve.testfill.needs, { observationId });
      if (form) await ctx.runMutation(internal.improve.testfill.queue, { observationId, testPacketId: await onePacket(ctx, form.formId, form.questions) });
    } catch (e) {
      await ctx.runMutation(internal.improve.testfill.noAnswers, { observationId, reason: `test data: ${e}` });
    }
  },
});

/** The schema itself could not be answered: the side whose survey wrote it fails, not the core. */
class SchemaError extends Error {}
