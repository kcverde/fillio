import type { PDFDocumentProxy } from "../pdf";
import type { ChoiceOption, FormField, RadioOption } from "./types";

interface TextBox {
  text: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fontSize: number;
}

interface RawAnnotation {
  id?: string;
  subtype?: string;
  fieldType?: string;
  fieldName?: string;
  alternativeText?: string;
  fieldValue?: unknown;
  exportValue?: string;
  buttonValue?: string;
  checkBox?: boolean;
  radioButton?: boolean;
  pushButton?: boolean;
  readOnly?: boolean;
  required?: boolean;
  maxLen?: number;
  multiLine?: boolean;
  comb?: boolean;
  password?: boolean;
  combo?: boolean;
  multiSelect?: boolean;
  options?: { exportValue?: unknown; displayValue?: unknown }[];
  rect?: number[];
}

function normalizeRect(rect?: number[]): [number, number, number, number] {
  if (!Array.isArray(rect) || rect.length < 4) return [0, 0, 0, 0];
  const [x1, y1, x2, y2] = rect;
  return [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
}

/** Cleans raw AcroForm/XFA field names into a readable fallback label. */
export function humanizeFieldName(fieldName: string): string {
  const leaf = fieldName
    .split(".")
    .map(part => part.replace(/\[\d+\]/g, "").trim())
    .filter(part => part && !/^(topmostsubform|form\d*|page\d*|subform\d*|sf\d*|body\d*)$/i.test(part))
    .pop() ?? fieldName;
  return leaf
    .replace(/\[\d+\]/g, "")
    .replace(/([a-z\d])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Opaque names like f1_01, Text1, CheckBox2 shouldn't outrank real printed labels on the page. */
function isOpaqueName(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return /^(f\d+[_-]?\d*|text\s*\d*|field\s*\d*|check\s*box\s*\d*|radio\s*(button|group)?\s*\d*|combo\s*box\s*\d*|dropdown\s*\d*|list\s*box\s*\d*|btn\s*\d*|tx\s*\d*|c\d+[_-]?\d*)$/i.test(trimmed);
}

function extractTextBoxes(items: readonly unknown[]): TextBox[] {
  const boxes: TextBox[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || !("str" in raw)) continue;
    const item = raw as { str?: string; transform?: number[]; width?: number; height?: number };
    const text = (item.str ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const tr = Array.isArray(item.transform) && item.transform.length >= 6 ? item.transform : [10, 0, 0, 10, 0, 0];
    const fontSize = Math.max(Math.hypot(tr[0], tr[1]), Math.hypot(tr[2], tr[3]), Math.abs(item.height ?? 0), 8);
    const x1 = tr[4];
    const y1 = tr[5];
    const width = typeof item.width === "number" && item.width > 0 ? item.width : text.length * fontSize * 0.5;
    const height = typeof item.height === "number" && item.height > 0 ? item.height : fontSize;
    boxes.push({ text, x1, y1, x2: x1 + width, y2: y1 + height, fontSize });
  }
  return boxes;
}

function joinLine(boxes: TextBox[]): string {
  return [...boxes]
    .sort((a, b) => a.x1 - b.x1)
    .map(b => b.text)
    .join(" ")
    .replace(/\s+([:.,;!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function findSpatialContext(
  rect: [number, number, number, number],
  boxes: TextBox[],
  preferRight: boolean,
): { label: string; nearbyText: string; sectionHeading: string } {
  if (!boxes.length) return { label: "", nearbyText: "", sectionHeading: "" };
  const [x1, y1, x2, y2] = rect;
  const midY = (y1 + y2) / 2;
  const band = Math.max(12, (y2 - y1) * 0.75);

  const leftBoxes = boxes.filter(b =>
    Math.abs((b.y1 + b.y2) / 2 - midY) <= band
    && b.x2 <= x1 + 8
    && x1 - b.x2 <= 240,
  );
  // Keep only the nearest contiguous run to the left of the widget so distant columns don't bleed in.
  leftBoxes.sort((a, b) => b.x2 - a.x2);
  const nearestLeft: TextBox[] = [];
  let leftCursor = x1;
  for (const box of leftBoxes) {
    if (leftCursor - box.x2 > 48 && nearestLeft.length > 0) break;
    nearestLeft.push(box);
    leftCursor = Math.min(leftCursor, box.x1);
  }
  const leftText = joinLine(nearestLeft).replace(/[:\s]+$/, "").trim();

  const rightBoxes = boxes.filter(b =>
    Math.abs((b.y1 + b.y2) / 2 - midY) <= band
    && b.x1 >= x2 - 6
    && b.x1 - x2 <= 180,
  );
  rightBoxes.sort((a, b) => a.x1 - b.x1);
  const nearestRight: TextBox[] = [];
  let rightCursor = x2;
  for (const box of rightBoxes) {
    if (box.x1 - rightCursor > 36 && nearestRight.length > 0) break;
    nearestRight.push(box);
    rightCursor = Math.max(rightCursor, box.x2);
  }
  const rightText = joinLine(nearestRight).replace(/^[:\s]+/, "").trim();

  // In PDF user space, "above" has a larger Y coordinate.
  const aboveBoxes = boxes.filter(b =>
    b.y1 >= y2 - 4
    && b.y1 - y2 <= 36
    && b.x2 >= x1 - 24
    && b.x1 <= x2 + 24,
  );
  let aboveText = "";
  if (aboveBoxes.length) {
    const minY = Math.min(...aboveBoxes.map(b => b.y1));
    aboveText = joinLine(aboveBoxes.filter(b => Math.abs(b.y1 - minY) <= 8)).replace(/[:\s]+$/, "").trim();
  }

  // Find nearest section heading above this widget (larger font, numbered section, or uppercase header).
  const medianFont = [...boxes].sort((a, b) => a.fontSize - b.fontSize)[Math.floor(boxes.length / 2)]?.fontSize ?? 10;
  const headingCandidates = boxes.filter(b => {
    if (b.y1 <= y2 + 4 || b.y1 - y2 > 360) return false;
    const isLarger = b.fontSize >= medianFont * 1.15;
    const isNumbered = /^(part|section|\d+\.)\s+[A-Za-z]/i.test(b.text);
    const isCaps = b.text.length >= 4 && b.text === b.text.toUpperCase() && /[A-Z]{3}/.test(b.text);
    return isLarger || isNumbered || isCaps;
  });
  let sectionHeading = "";
  if (headingCandidates.length) {
    const closestY = Math.min(...headingCandidates.map(b => b.y1));
    sectionHeading = joinLine(headingCandidates.filter(b => Math.abs(b.y1 - closestY) <= 6)).slice(0, 120);
  }

  const label = preferRight
    ? (rightText || leftText || aboveText)
    : (leftText || aboveText || rightText);

  const nearbyParts = [
    sectionHeading && `Section: ${sectionHeading}`,
    leftText && `Left: ${leftText}`,
    aboveText && `Above: ${aboveText}`,
    rightText && `Right: ${rightText}`,
  ].filter(Boolean);

  return { label, nearbyText: nearbyParts.join(" | "), sectionHeading };
}

function readStoredValue(pdf: PDFDocumentProxy, widgetId: string): { has: boolean; value: unknown } {
  const storage = pdf.annotationStorage;
  if (!storage || !storage.has(widgetId)) return { has: false, value: undefined };
  const raw = storage.getRawValue(widgetId) as { value?: unknown } | undefined;
  return { has: true, value: raw?.value };
}

function textCurrentValue(pdf: PDFDocumentProxy, widgetIds: string[], fieldValue: unknown): string {
  for (const id of widgetIds) {
    const stored = readStoredValue(pdf, id);
    if (stored.has && stored.value !== undefined && stored.value !== null) return String(stored.value);
  }
  return typeof fieldValue === "string" ? fieldValue : fieldValue == null ? "" : String(fieldValue);
}

function checkboxCurrentValue(pdf: PDFDocumentProxy, widgetIds: string[], exportValue: string, fieldValue: unknown): boolean {
  for (const id of widgetIds) {
    const stored = readStoredValue(pdf, id);
    if (stored.has && stored.value !== undefined) {
      if (typeof stored.value === "boolean") return stored.value;
      if (typeof stored.value === "string") return stored.value !== "Off" && stored.value !== "";
    }
  }
  return typeof fieldValue === "string" && fieldValue !== "Off" && fieldValue === exportValue;
}

function choiceCurrentValue(pdf: PDFDocumentProxy, widgetIds: string[], fieldValue: unknown, multiSelect: boolean): string | string[] {
  for (const id of widgetIds) {
    const stored = readStoredValue(pdf, id);
    if (stored.has && stored.value !== undefined) {
      if (multiSelect) {
        return Array.isArray(stored.value) ? stored.value.map(String) : stored.value ? [String(stored.value)] : [];
      }
      if (Array.isArray(stored.value)) return stored.value[0] ? String(stored.value[0]) : "";
      return stored.value ? String(stored.value) : "";
    }
  }
  if (multiSelect) {
    if (Array.isArray(fieldValue)) return fieldValue.map(String);
    return typeof fieldValue === "string" && fieldValue ? [fieldValue] : [];
  }
  if (Array.isArray(fieldValue)) return fieldValue[0] ? String(fieldValue[0]) : "";
  return typeof fieldValue === "string" ? fieldValue : "";
}

function radioCurrentValue(pdf: PDFDocumentProxy, options: RadioOption[], defaultFieldValue: unknown): string {
  for (const opt of options) {
    const stored = readStoredValue(pdf, opt.widgetId);
    if (stored.has) {
      if (stored.value === true) return opt.buttonValue;
      if (typeof stored.value === "string" && stored.value === opt.buttonValue) return opt.buttonValue;
    }
  }
  // If any radio sibling was explicitly modified to false in storage and none is true, treat group as cleared.
  if (options.some(opt => readStoredValue(pdf, opt.widgetId).has)) return "";
  if (typeof defaultFieldValue === "string" && defaultFieldValue !== "Off") {
    const match = options.find(opt => opt.buttonValue === defaultFieldValue);
    if (match) return match.buttonValue;
  }
  return "";
}

function chooseBestLabel(alternativeText: string, spatialLabel: string, fieldName: string): string {
  const alt = alternativeText.trim();
  const spatial = spatialLabel.trim();
  const humanized = humanizeFieldName(fieldName);
  if (alt && !isOpaqueName(alt)) return alt;
  if (spatial && !isOpaqueName(spatial)) return spatial;
  if (alt) return alt;
  if (humanized && !isOpaqueName(humanized)) return humanized;
  return spatial || humanized || fieldName || "Form field";
}

export async function extractAcroFormFields(pdf: PDFDocumentProxy): Promise<FormField[]> {
  const fieldObjects = await pdf.getFieldObjects().catch(() => null);
  const fields: FormField[] = [];
  const textByFieldName = new Map<string, FormField>();
  const checkboxByNameExport = new Map<string, FormField>();
  const radioGroups = new Map<string, {
    fieldName: string;
    page: number;
    rect: [number, number, number, number];
    alternativeText: string;
    nearbyText: string;
    sectionHeading: string;
    readOnly: boolean;
    required: boolean;
    defaultFieldValue: unknown;
    options: RadioOption[];
  }>();

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const annotations = (await page.getAnnotations({ intent: "display" }).catch(() => [])) as RawAnnotation[];
    const widgets = annotations.filter(ann => ann && ann.subtype === "Widget" && !ann.pushButton && typeof ann.id === "string");
    if (!widgets.length) continue;

    const textContent = await page.getTextContent().catch(() => ({ items: [] }));
    const boxes = extractTextBoxes(textContent.items);

    for (const ann of widgets) {
      const widgetId = ann.id!;
      const fieldName = typeof ann.fieldName === "string" ? ann.fieldName : widgetId;
      const rect = normalizeRect(ann.rect);
      const alternativeText = typeof ann.alternativeText === "string" ? ann.alternativeText.trim() : "";
      const readOnly = Boolean(ann.readOnly);
      const required = Boolean(ann.required);
      const metaList = fieldObjects && fieldName
        ? (fieldObjects instanceof Map ? fieldObjects.get(fieldName) : (fieldObjects as Record<string, unknown[]>)[fieldName])
        : undefined;
      const meta = Array.isArray(metaList) ? metaList[0] as { defaultValue?: unknown; value?: unknown } | undefined : undefined;

      if (ann.fieldType === "Sig") {
        const spatial = findSpatialContext(rect, boxes, false);
        fields.push({
          id: widgetId,
          widgetId,
          widgetIds: [widgetId],
          fieldName,
          kind: "signature",
          page: pageNumber,
          rect,
          label: chooseBestLabel(alternativeText, spatial.label, fieldName),
          alternativeText,
          nearbyText: spatial.nearbyText,
          sectionHeading: spatial.sectionHeading,
          readOnly,
          required,
          currentValue: "",
        });
        continue;
      }

      if (ann.fieldType === "Btn" && ann.radioButton) {
        const buttonValue = typeof ann.buttonValue === "string" ? ann.buttonValue : widgetId;
        const spatial = findSpatialContext(rect, boxes, true);
        const optionLabel = spatial.label || buttonValue;
        const groupKey = fieldName || widgetId;
        let group = radioGroups.get(groupKey);
        if (!group) {
          const groupSpatial = findSpatialContext(rect, boxes, false);
          group = {
            fieldName: groupKey,
            page: pageNumber,
            rect,
            alternativeText,
            nearbyText: groupSpatial.nearbyText || spatial.nearbyText,
            sectionHeading: groupSpatial.sectionHeading || spatial.sectionHeading,
            readOnly,
            required,
            defaultFieldValue: ann.fieldValue ?? meta?.value,
            options: [],
          };
          radioGroups.set(groupKey, group);
        } else {
          if (!group.alternativeText && alternativeText) group.alternativeText = alternativeText;
          if (required) group.required = true;
          if (!readOnly) group.readOnly = false;
        }
        group.options.push({
          widgetId,
          buttonValue,
          label: optionLabel,
          rect,
          page: pageNumber,
        });
        continue;
      }

      if (ann.fieldType === "Btn" && ann.checkBox) {
        const exportValue = typeof ann.exportValue === "string" && ann.exportValue ? ann.exportValue : "Yes";
        const key = `${fieldName}\u0000${exportValue}`;
        const existing = checkboxByNameExport.get(key);
        if (existing) {
          existing.widgetIds.push(widgetId);
          existing.currentValue = checkboxCurrentValue(pdf, existing.widgetIds, exportValue, ann.fieldValue ?? meta?.value);
          continue;
        }
        const spatial = findSpatialContext(rect, boxes, true);
        const field: FormField = {
          id: widgetId,
          widgetId,
          widgetIds: [widgetId],
          fieldName,
          kind: "checkbox",
          page: pageNumber,
          rect,
          label: chooseBestLabel(alternativeText, spatial.label, fieldName),
          alternativeText,
          nearbyText: spatial.nearbyText,
          sectionHeading: spatial.sectionHeading,
          readOnly,
          required,
          exportValue,
          currentValue: checkboxCurrentValue(pdf, [widgetId], exportValue, ann.fieldValue ?? meta?.value),
        };
        checkboxByNameExport.set(key, field);
        fields.push(field);
        continue;
      }

      if (ann.fieldType === "Ch") {
        const options: ChoiceOption[] = Array.isArray(ann.options)
          ? ann.options
              .filter(opt => opt && typeof opt.exportValue === "string")
              .map(opt => ({
                exportValue: String(opt.exportValue),
                displayValue: typeof opt.displayValue === "string" && opt.displayValue ? opt.displayValue : String(opt.exportValue),
              }))
          : [];
        const multiSelect = Boolean(ann.multiSelect);
        const spatial = findSpatialContext(rect, boxes, false);
        fields.push({
          id: widgetId,
          widgetId,
          widgetIds: [widgetId],
          fieldName,
          kind: "choice",
          page: pageNumber,
          rect,
          label: chooseBestLabel(alternativeText, spatial.label, fieldName),
          alternativeText,
          nearbyText: spatial.nearbyText,
          sectionHeading: spatial.sectionHeading,
          readOnly,
          required,
          options,
          multiSelect,
          combo: Boolean(ann.combo),
          currentValue: choiceCurrentValue(pdf, [widgetId], ann.fieldValue ?? meta?.value, multiSelect),
        });
        continue;
      }

      if (ann.fieldType === "Tx") {
        // Multiple text widgets sharing the same AcroForm fieldName mirror the same value.
        const existing = fieldName ? textByFieldName.get(fieldName) : undefined;
        if (existing) {
          existing.widgetIds.push(widgetId);
          existing.currentValue = textCurrentValue(pdf, existing.widgetIds, ann.fieldValue ?? meta?.value);
          continue;
        }
        const spatial = findSpatialContext(rect, boxes, false);
        const maxLen = typeof ann.maxLen === "number" && ann.maxLen > 0 ? ann.maxLen : undefined;
        const field: FormField = {
          id: widgetId,
          widgetId,
          widgetIds: [widgetId],
          fieldName,
          kind: "text",
          page: pageNumber,
          rect,
          label: chooseBestLabel(alternativeText, spatial.label, fieldName),
          alternativeText,
          nearbyText: spatial.nearbyText,
          sectionHeading: spatial.sectionHeading,
          readOnly,
          required,
          maxLen,
          multiLine: Boolean(ann.multiLine),
          comb: Boolean(ann.comb),
          password: Boolean(ann.password),
          currentValue: textCurrentValue(pdf, [widgetId], ann.fieldValue ?? meta?.value),
        };
        if (fieldName) textByFieldName.set(fieldName, field);
        fields.push(field);
      }
    }
  }

  for (const group of radioGroups.values()) {
    const primary = group.options[0];
    if (!primary) continue;
    fields.push({
      id: `radio:${group.fieldName}`,
      widgetId: primary.widgetId,
      widgetIds: group.options.map(o => o.widgetId),
      fieldName: group.fieldName,
      kind: "radio",
      page: group.page,
      rect: group.rect,
      label: chooseBestLabel(group.alternativeText, "", group.fieldName),
      alternativeText: group.alternativeText,
      nearbyText: group.nearbyText,
      sectionHeading: group.sectionHeading,
      readOnly: group.readOnly,
      required: group.required,
      radioOptions: group.options,
      currentValue: radioCurrentValue(pdf, group.options, group.defaultFieldValue),
    });
  }

  // Stable visual reading order: page ascending, top-to-bottom (higher Y first), left-to-right.
  fields.sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    const dy = b.rect[3] - a.rect[3];
    if (Math.abs(dy) > 6) return dy;
    return a.rect[0] - b.rect[0];
  });

  return fields;
}

/** Updates currentValue snapshots on an already-extracted field list after applying/undoing fills. */
export function refreshFieldCurrentValues(pdf: PDFDocumentProxy, fields: FormField[]): FormField[] {
  return fields.map(field => {
    if (field.kind === "text") {
      return { ...field, currentValue: textCurrentValue(pdf, field.widgetIds, field.currentValue) };
    }
    if (field.kind === "checkbox") {
      return { ...field, currentValue: checkboxCurrentValue(pdf, field.widgetIds, field.exportValue ?? "Yes", field.currentValue ? field.exportValue ?? "Yes" : "Off") };
    }
    if (field.kind === "choice") {
      return { ...field, currentValue: choiceCurrentValue(pdf, field.widgetIds, field.currentValue, Boolean(field.multiSelect)) };
    }
    if (field.kind === "radio" && field.radioOptions) {
      return { ...field, currentValue: radioCurrentValue(pdf, field.radioOptions, field.currentValue) };
    }
    return field;
  });
}

/** Finds the nearest printed label/section heading around an arbitrary PDF user-space rect (used for FreeText capture). */
export async function findSpatialLabelForRect(
  pdf: PDFDocumentProxy,
  pageNumber: number,
  rect: number[],
): Promise<{ label: string; nearbyText: string; sectionHeading: string }> {
  if (pageNumber < 1 || pageNumber > pdf.numPages) return { label: "", nearbyText: "", sectionHeading: "" };
  try {
    const page = await pdf.getPage(pageNumber);
    const textContent = await page.getTextContent();
    const boxes = extractTextBoxes(textContent.items);
    return findSpatialContext(normalizeRect(rect), boxes, false);
  } catch {
    return { label: "", nearbyText: "", sectionHeading: "" };
  }
}

export function hasNonEmptyValue(field: FormField): boolean {
  if (typeof field.currentValue === "boolean") return field.currentValue;
  if (Array.isArray(field.currentValue)) return field.currentValue.length > 0;
  return field.currentValue.trim().length > 0;
}
