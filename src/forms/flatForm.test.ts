import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { openPdf } from "../testing/pdfjs";
import { buildPrintedFreeTextItems } from "./applyFill";
import { extractPrintedFormFields } from "./flatForm";
import type { ProposedFill } from "./types";

async function buildPrintedFormPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([612, 792]);

  page.drawText("1. PATIENT REGISTRATION", { x: 48, y: 740, size: 15, font: bold });

  // Drawn horizontal rule with left label
  page.drawText("Full Name:", { x: 48, y: 700, size: 11, font });
  page.drawLine({ start: { x: 116, y: 699 }, end: { x: 340, y: 699 }, thickness: 1, color: rgb(0, 0, 0) });

  // Inline underscore run
  page.drawText("Email: ________________________", { x: 48, y: 660, size: 11, font });

  // Labeled box with small top-left caption and empty interior
  page.drawRectangle({ x: 48, y: 585, width: 220, height: 42, borderWidth: 1, borderColor: rgb(0, 0, 0) });
  page.drawText("City", { x: 54, y: 615, size: 8, font });

  // Printed vector checkbox (10x10 square) with right label
  page.drawRectangle({ x: 48, y: 542, width: 11, height: 11, borderWidth: 1, borderColor: rgb(0, 0, 0) });
  page.drawText("Send paperless receipts", { x: 66, y: 544, size: 10, font });

  // ASCII printed checkbox
  page.drawText("[ ] Confirm accuracy", { x: 48, y: 514, size: 10, font });

  // Signature line — MUST NOT be double-claimed as a printed text form field
  page.drawText("Applicant Signature:", { x: 48, y: 460, size: 11, font });
  page.drawLine({ start: { x: 165, y: 459 }, end: { x: 360, y: 459 }, thickness: 1, color: rgb(0, 0, 0) });

  return doc.save();
}

async function buildProseOnlyPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  page.drawText("Annual Report", { x: 48, y: 740, size: 18, font });
  page.drawLine({ start: { x: 48, y: 728 }, end: { x: 564, y: 728 }, thickness: 1, color: rgb(0, 0, 0) });
  page.drawText("This report summarizes financial results for the fiscal year.", { x: 48, y: 700, size: 11, font });
  return doc.save();
}

describe("forms/flatForm", () => {
  it("detects drawn rules, underscore runs, labeled boxes, and printed checkboxes while skipping signature lines", async () => {
    const pdf = await openPdf(await buildPrintedFormPdf());
    const fields = await extractPrintedFormFields(pdf);

    const labels = fields.map(f => f.label);
    expect(labels).toContain("Full Name");
    expect(labels).toContain("Email");
    expect(labels).toContain("City");
    expect(labels).toContain("Send paperless receipts");
    expect(labels).toContain("Confirm accuracy");
    expect(labels.some(l => /signature/i.test(l))).toBe(false);

    expect(fields.every(f => f.source === "printed")).toBe(true);
    expect(fields.find(f => f.label === "Full Name")?.kind).toBe("text");
    expect(fields.find(f => f.label === "Full Name")?.sectionHeading).toContain("PATIENT REGISTRATION");
    expect(fields.find(f => f.label === "City")?.kind).toBe("text");
    expect(fields.find(f => f.label === "Send paperless receipts")?.kind).toBe("checkbox");
    expect(fields.find(f => f.label === "Confirm accuracy")?.kind).toBe("checkbox");

    // Verify buildPrintedFreeTextItems produces auto-sized text and centered checkmarks.
    const fullName = fields.find(f => f.label === "Full Name")!;
    const checkbox = fields.find(f => f.label === "Send paperless receipts")!;
    const fills: ProposedFill[] = [
      { fieldId: fullName.id, value: "Ada Lovelace", source: "local", confidence: "high", protectedLocally: true, selected: true },
      { fieldId: checkbox.id, value: true, source: "manual", confidence: "high", protectedLocally: true, selected: true },
    ];
    const items = buildPrintedFreeTextItems(fields, fills);
    expect(items).toHaveLength(2);
    expect(items[0].value).toBe("Ada Lovelace");
    expect(items[0].page).toBe(0);
    expect(items[0].fontSize).toBeGreaterThanOrEqual(8);
    expect(items[1].value).toBe("✓");
  });

  it("produces zero false positives on ordinary prose PDFs with full-width divider lines", async () => {
    const pdf = await openPdf(await buildProseOnlyPdf());
    const fields = await extractPrintedFormFields(pdf);
    expect(fields).toEqual([]);
  });
});
