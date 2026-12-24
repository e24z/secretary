"use node";
// Makes an applicant's PDFs from Markdown, which needs Node.
import { ConvexError, v } from "convex/values";
import { internalAction } from "../shared/functions";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { makePdf } from "./pdf";

/** A CV or cover letter as a one-page PDF, kept as the applicant's document, with a link to it. */
export const make = internalAction({
  args: { name: v.string(), markdown: v.string(), style: v.optional(v.union(v.literal("jake"), v.literal("plain"))), applicationId: v.optional(v.id("applications")) },
  handler: async (ctx, { name, markdown, style = "jake", applicationId }): Promise<{ documentId: Id<"documents">; url: string }> => {
    const { pdf, pages } = await makePdf({ markdown, style, title: name });
    if (pages > 1) throw new ConvexError(`It came to ${pages} pages; a CV or cover letter must fit on one. Shorten it and make it again.`);
    const storageId = await ctx.storage.store(new Blob([new Uint8Array(pdf)], { type: "application/pdf" }));
    const documentId = await ctx.runMutation(internal.apply.applicant.keepDocument, { name, storageId, source: markdown, style, applicationId });
    return { documentId, url: (await ctx.storage.getUrl(storageId))! };
  },
});
