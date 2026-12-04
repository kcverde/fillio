import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { openPdf } from "../testing/pdfjs";
import { extractAcroFormFields, humanizeFieldName } from "./acroForm";

async function buildSampleAcroForm() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();

  page.drawText("1. APPLICANT INFORMATION", { x: 48, y: 740, size: 15, font: bold });

  page.drawText("Full Name:", { x: 48, y: 700, size: 11, font });
  const opaqueName = form.createTextField("f1_01");
  opaqueName.setMaxLength(40);
  opaqueName.addToPage(page, { x: 140, y: 694, width: 220, height: 22 });

  page.drawText("State:", { x: 48, y: 654, size: 11, font });
  const state = form.createDropdown("applicant_state");
  state.addOptions(["CA", "NY", "TX"]);
  state.addToPage(page, { x: 140, y: 648, width: 120, height: 22 });

  const agree = form.createCheckBox("agree_terms");
  agree.addToPage(page, { x: 48, y: 604, width: 16, height: 16 });
  page.drawText("I agree to the terms", { x: 72, y: 607, size: 11, font });

  page.drawText("Preferred Contact", { x: 48, y: 568, size: 11, font });
  const contact = form.createRadioGroup("preferred_contact");
  contact.addOptionToPage("Email", page, { x: 48, y: 540, width: 16, height: 16 });
  page.drawText("Email", { x: 70, y: 543, size: 11, font });
  contact.addOptionToPage("Phone", page, { x: 140, y: 540, width: 16, height: 16 });
  page.drawText("Phone", { x: 162, y: 543, size: 11, font });

  const readOnly = form.createTextField("office_use_only");
  readOnly.setText("INTERNAL");
  readOnly.enableReadOnly();
  readOnly.addToPage(page, { x: 140, y: 494, width: 150, height: 22 });

  return doc.save();
}

describe("forms/acroForm", () => {
  it("extracts text, choice, checkbox, and grouped radio fields with spatial labels and section headings", async () => {
    const bytes = await buildSampleAcroForm();
    const pdf = await openPdf(bytes);
    const fields = await extractAcroFormFields(pdf);

    const nameField = fields.find(f => f.fieldName === "f1_01");
    expect(nameField).toBeDefined();
    expect(nameField?.kind).toBe("text");
    expect(nameField?.label).toBe("Full Name");
    expect(nameField?.sectionHeading).toContain("APPLICANT INFORMATION");
    expect(nameField?.maxLen).toBe(40);
    expect(nameField?.readOnly).toBe(false);

    const stateField = fields.find(f => f.fieldName === "applicant_state");
    expect(stateField?.kind).toBe("choice");
    expect(stateField?.options?.map(o => o.exportValue)).toEqual(["CA", "NY", "TX"]);

    const agreeField = fields.find(f => f.fieldName === "agree_terms");
    expect(agreeField?.kind).toBe("checkbox");
    expect(agreeField?.label).toBe("I agree to the terms");
    expect(agreeField?.currentValue).toBe(false);

    const radioField = fields.find(f => f.fieldName === "preferred_contact");
    expect(radioField?.kind).toBe("radio");
    expect(radioField?.id).toBe("radio:preferred_contact");
    expect(radioField?.radioOptions).toHaveLength(2);
    expect(radioField?.radioOptions?.map(o => o.buttonValue)).toEqual(["Email", "Phone"]);
    expect(radioField?.radioOptions?.map(o => o.label)).toEqual(["Email", "Phone"]);

    const roField = fields.find(f => f.fieldName === "office_use_only");
    expect(roField?.readOnly).toBe(true);
    expect(roField?.currentValue).toBe("INTERNAL");
  });

  it("humanizes XFA and camelCase AcroForm names cleanly", () => {
    expect(humanizeFieldName("topmostSubform[0].Page1[0].firstName[0]")).toBe("first Name");
    expect(humanizeFieldName("applicant_postal_code")).toBe("applicant postal code");
  });
});
