import { describe, expect, it } from "vitest";
import { extractText, getDocumentProxy } from "unpdf";
import { makePdf } from "../convex/apply/pdf";

// A fictional applicant's CV.
const cv = `# Ada Example

ada@example.test · Exampleton

## Experience

### **Example Ltd** | London

#### *Research assistant* | Jun 2025 – Aug 2025

- Built a small thing that measured another thing.

## Education

BSc Mathematics, Example University`;

// Fetches the fonts from jsDelivr.
describe("a CV as a PDF", () => {
  it("fits one page, with text a form's own reader can take out", async () => {
    for (const style of ["jake", "plain"] as const) {
      const { pdf, pages } = await makePdf({ markdown: cv, style, title: "CV" });
      expect(pages).toBe(1);
      expect(new TextDecoder().decode(pdf.slice(0, 5))).toBe("%PDF-");
      const { text } = await extractText(await getDocumentProxy(new Uint8Array(pdf)), { mergePages: true });
      for (const part of ["Ada Example", "Example Ltd", "Research assistant", "Jun 2025 – Aug 2025"]) expect(text).toContain(part);
      expect(text).not.toMatch(/[#*|]/u);
    }
  }, 60_000);

  it("counts a long one's pages", async () => {
    expect((await makePdf({ markdown: `${cv}\n\n${"- A line that keeps going\n".repeat(120)}`, title: "CV" })).pages).toBeGreaterThan(1);
  }, 60_000);
});
