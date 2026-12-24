import type { Question } from "../../convex/shared/types";

const checkedLabels = (sel: string) =>
  `return page.locator('${sel} input:checked').evaluateAll(els => els.map(e => e.parentElement.textContent.trim()));`;

/** An observation of form.html, as a surveyor would write it. */
export const questions: Question[] = [
  { key: "name", label: "Full name", kind: "text", required: true, locator: "#name", reader: "return page.locator('#name').inputValue();" },
  { key: "country", label: "Country", kind: "select", required: true, options: ["France", "Kenya"], locator: "#country",
    reader: "const t = await page.locator('#country option:checked').textContent(); return t === 'Select…' ? '' : t;" },
  { key: "auth", label: "Authorised to work?", kind: "choice", required: true, options: ["Yes", "No"], locator: "#auth",
    reader: "const v = await page.locator('#auth input:checked').evaluateAll(e => e.map(x => x.parentElement.textContent.trim())); return v[0] ?? '';" },
  { key: "visa", label: "Visa type", kind: "text", required: true, revealedBy: { key: "auth", values: ["No"] }, locator: "#visa",
    reader: "if (!(await page.locator('#visa').isVisible())) return null; return page.locator('#visa').inputValue();" },
  { key: "langs", label: "Languages", kind: "choice", multiple: true, required: false, options: ["English", "French"], locator: "#langs",
    reader: checkedLabels("#langs") },
  { key: "cv", label: "CV", kind: "file", required: true, locator: "#cv", reader: "return readFiles(page.locator('#cv'));" },
];
