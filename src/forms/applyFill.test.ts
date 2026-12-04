// @vitest-environment jsdom
import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { openPdf } from "../testing/pdfjs";
import { extractAcroFormFields, refreshFieldCurrentValues } from "./acroForm";
import { applyFormFills, undoFormFill } from "./applyFill";
import type { ProposedFill } from "./types";

async function buildFillablePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();

  page.drawText("Name:", { x: 48, y: 720, size: 11, font });
  const name = form.createTextField("full_name");
  name.setMaxLength(12);
  name.addToPage(page, { x: 120, y: 714, width: 200, height: 22 });

  const newsletter = form.createCheckBox("newsletter");
  newsletter.addToPage(page, { x: 48, y: 670, width: 16, height: 16 });

  const plan = form.createRadioGroup("plan");
  plan.addOptionToPage("Basic", page, { x: 48, y: 630, width: 16, height: 16 });
  plan.addOptionToPage("Pro", page, { x: 120, y: 630, width: 16, height: 16 });

  const state = form.createDropdown("state");
  state.addOptions(["CA", "NY", "WA"]);
  state.addToPage(page, { x: 48, y: 580, width: 120, height: 22 });

  const locked = form.createTextField("locked_code");
  locked.setText("KEEP");
  locked.enableReadOnly();
  locked.addToPage(page, { x: 48, y: 530, width: 120, height: 22 });

  return doc.save();
}

describe("forms/applyFill", () => {
  it("applies validated fills to annotationStorage + DOM, persists via saveDocument(), and reverts atomically on Undo", async () => {
    const bytes = await buildFillablePdf();
    const pdf = await openPdf(bytes);
    const fields = await extractAcroFormFields(pdf);

    const nameField = fields.find(f => f.fieldName === "full_name")!;
    const checkField = fields.find(f => f.fieldName === "newsletter")!;
    const radioField = fields.find(f => f.fieldName === "plan")!;
    const choiceField = fields.find(f => f.fieldName === "state")!;
    const lockedField = fields.find(f => f.fieldName === "locked_code")!;

    // Simulate rendered PDF.js annotationLayer inputs in the DOM.
    const container = document.createElement("div");
    const layer = document.createElement("div");
    layer.className = "annotationLayer";
    const textInput = document.createElement("input");
    textInput.type = "text";
    textInput.setAttribute("data-element-id", nameField.widgetId);
    const checkInput = document.createElement("input");
    checkInput.type = "checkbox";
    checkInput.setAttribute("data-element-id", checkField.widgetId);
    const radioBasic = document.createElement("input");
    radioBasic.type = "radio";
    radioBasic.setAttribute("data-element-id", radioField.radioOptions![0].widgetId);
    const radioPro = document.createElement("input");
    radioPro.type = "radio";
    radioPro.setAttribute("data-element-id", radioField.radioOptions![1].widgetId);
    const select = document.createElement("select");
    select.setAttribute("data-element-id", choiceField.widgetId);
    for (const opt of ["CA", "NY", "WA"]) {
      const option = document.createElement("option");
      option.value = opt;
      option.textContent = opt;
      select.append(option);
    }
    layer.append(textInput, checkInput, radioBasic, radioPro, select);
    container.append(layer);

    const fills: ProposedFill[] = [
      { fieldId: nameField.id, value: "Ada Lovelace Extra", source: "local", confidence: "high", protectedLocally: true, selected: true },
      { fieldId: checkField.id, value: true, source: "ai", confidence: "high", protectedLocally: false, selected: true },
      { fieldId: radioField.id, value: "Pro", source: "ai", confidence: "high", protectedLocally: false, selected: true },
      { fieldId: choiceField.id, value: "WA", source: "local", confidence: "high", protectedLocally: true, selected: true },
      // Read-only field must be ignored even if passed.
      { fieldId: lockedField.id, value: "HACKED", source: "ai", confidence: "high", protectedLocally: false, selected: true },
    ];

    const { applied, snapshot } = applyFormFills(pdf, container, fields, fills);
    expect(applied).toBe(4);

    // Enforces maxLen=12 and syncs DOM immediately.
    expect(textInput.value).toBe("Ada Lovelace");
    expect(checkInput.checked).toBe(true);
    expect(radioBasic.checked).toBe(false);
    expect(radioPro.checked).toBe(true);
    expect(select.value).toBe("WA");

    // Verify pdf.saveDocument() writes the filled values into real PDF bytes.
    // Copy into jsdom's Uint8Array realm so pdf-lib's instanceof check accepts it.
    const savedBytes = new Uint8Array(await pdf.saveDocument());
    const reloaded = await PDFDocument.load(savedBytes);
    const reloadedForm = reloaded.getForm();
    expect(reloadedForm.getTextField("full_name").getText()).toBe("Ada Lovelace");
    expect(reloadedForm.getCheckBox("newsletter").isChecked()).toBe(true);
    expect(reloadedForm.getRadioGroup("plan").getSelected()).toBe("Pro");
    expect(reloadedForm.getDropdown("state").getSelected()).toEqual(["WA"]);
    expect(reloadedForm.getTextField("locked_code").getText()).toBe("KEEP");

    // Verify atomic Undo restores storage and rendered DOM cleanly.
    undoFormFill(pdf, container, snapshot);
    expect(textInput.value).toBe("");
    expect(checkInput.checked).toBe(false);
    expect(radioPro.checked).toBe(false);
    expect(select.selectedIndex).toBe(-1);
    const refreshed = refreshFieldCurrentValues(pdf, fields);
    expect(refreshed.find(f => f.fieldName === "full_name")?.currentValue).toBe("");
    expect(refreshed.find(f => f.fieldName === "newsletter")?.currentValue).toBe(false);
    expect(refreshed.find(f => f.fieldName === "plan")?.currentValue).toBe("");
  });
});
