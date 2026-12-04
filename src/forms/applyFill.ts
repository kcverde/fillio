import type { FormFreeTextItem } from "../markup";
import type { PDFDocumentProxy } from "../pdf";
import { clampToField } from "./transforms";
import type { FillSnapshotEntry, FillUndoSnapshot, FormField, ProposedFill } from "./types";

function cloneStorageEntry(value: unknown): unknown {
  if (value && typeof value === "object") {
    try { return structuredClone(value); } catch { return { ...(value as Record<string, unknown>) }; }
  }
  return value;
}

function escapeSelector(id: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(id);
  return id.replace(/([!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~])/g, "\\$1");
}

function syncRenderedWidget(
  container: HTMLElement | null,
  widgetId: string,
  kind: FormField["kind"],
  value: string | boolean | string[],
) {
  if (!container) return;
  const selector = `.annotationLayer [data-element-id="${escapeSelector(widgetId)}"]`;
  const elements = container.querySelectorAll<HTMLElement>(selector);
  for (const el of elements) {
    if (kind === "text" && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
      el.value = typeof value === "string" ? value : String(value ?? "");
      const section = el.closest("section.textWidgetAnnotation");
      if (section?.classList.contains("hasOwnCanvas")) {
        section.classList.add("sandboxModified");
      }
    } else if ((kind === "checkbox" || kind === "radio") && el instanceof HTMLInputElement) {
      el.checked = Boolean(value);
    } else if (kind === "choice" && el instanceof HTMLSelectElement) {
      const selectedSet = new Set(Array.isArray(value) ? value : value ? [String(value)] : []);
      // Remove PDF.js's hidden blank placeholder option once a real choice is selected.
      if (selectedSet.size > 0) {
        const first = el.options[0];
        if (first && first.hidden && first.value === " ") first.remove();
      }
      for (const option of Array.from(el.options)) {
        option.selected = selectedSet.has(option.value);
      }
      if (!el.multiple) {
        if (selectedSet.size === 0) el.selectedIndex = -1;
        else if (!Array.isArray(value) && typeof value === "string") el.value = value;
      }
    }
  }
}

function validateValueForField(field: FormField, rawValue: string | boolean | string[]): { valid: true; value: string | boolean | string[] } | { valid: false } {
  if (field.readOnly || field.kind === "signature") return { valid: false };
  if (field.kind === "text") {
    const str = clampToField(typeof rawValue === "string" ? rawValue : String(rawValue ?? ""), field);
    return { valid: true, value: str };
  }
  if (field.kind === "checkbox") {
    return { valid: true, value: Boolean(rawValue) };
  }
  if (field.kind === "radio") {
    const chosen = typeof rawValue === "string" ? rawValue : "";
    if (!chosen) return { valid: true, value: "" };
    const exists = field.radioOptions?.some(opt => opt.buttonValue === chosen);
    return exists ? { valid: true, value: chosen } : { valid: false };
  }
  if (field.kind === "choice") {
    const allowed = new Set((field.options ?? []).map(opt => opt.exportValue));
    if (field.multiSelect) {
      const list = (Array.isArray(rawValue) ? rawValue : rawValue ? [String(rawValue)] : []).filter(v => allowed.has(v));
      return list.length ? { valid: true, value: list } : { valid: false };
    }
    const single = Array.isArray(rawValue) ? (rawValue[0] ?? "") : String(rawValue ?? "");
    if (!single) return { valid: true, value: "" };
    return allowed.has(single) ? { valid: true, value: single } : { valid: false };
  }
  return { valid: false };
}

/**
 * Applies selected ProposedFills to PDF.js annotationStorage and syncs rendered DOM widgets.
 * Returns an atomic snapshot so Undo can restore every touched widget to its exact prior state.
 */
export function applyFormFills(
  pdf: PDFDocumentProxy,
  container: HTMLElement | null,
  fields: FormField[],
  fills: ProposedFill[],
): { applied: number; snapshot: FillUndoSnapshot } {
  const storage = pdf.annotationStorage;
  const fieldById = new Map(fields.map(f => [f.id, f]));
  const snapshotted = new Set<string>();
  const entries: FillSnapshotEntry[] = [];
  let applied = 0;

  const capturePrior = (widgetId: string, domKind: FormField["kind"], initialPdfValue: string | boolean | string[]) => {
    if (snapshotted.has(widgetId)) return;
    snapshotted.add(widgetId);
    const hadPrior = storage.has(widgetId);
    const priorValue = hadPrior ? cloneStorageEntry(storage.getRawValue(widgetId)) : undefined;
    entries.push({ widgetId, hadPrior, priorValue, domKind, initialPdfValue });
  };

  for (const fill of fills) {
    if (!fill.selected) continue;
    const field = fieldById.get(fill.fieldId);
    if (!field || field.source === "printed") continue;
    const validated = validateValueForField(field, fill.value);
    if (!validated.valid) continue;

    if (field.kind === "text") {
      const text = validated.value as string;
      for (const widgetId of field.widgetIds) {
        capturePrior(widgetId, "text", typeof field.currentValue === "string" ? field.currentValue : "");
        storage.setValue(widgetId, { value: text });
        syncRenderedWidget(container, widgetId, "text", text);
      }
      applied++;
      continue;
    }

    if (field.kind === "checkbox") {
      const checked = validated.value as boolean;
      // Match PDF.js CheckboxWidgetAnnotationElement: checking a box unchecks siblings sharing fieldName with another exportValue.
      if (checked && field.fieldName) {
        for (const sibling of fields) {
          if (sibling.kind === "checkbox" && sibling.fieldName === field.fieldName && sibling.id !== field.id) {
            const siblingChecked = sibling.exportValue === field.exportValue;
            for (const sibId of sibling.widgetIds) {
              capturePrior(sibId, "checkbox", Boolean(sibling.currentValue));
              storage.setValue(sibId, { value: siblingChecked });
              syncRenderedWidget(container, sibId, "checkbox", siblingChecked);
            }
          }
        }
      }
      for (const widgetId of field.widgetIds) {
        capturePrior(widgetId, "checkbox", Boolean(field.currentValue));
        storage.setValue(widgetId, { value: checked });
        syncRenderedWidget(container, widgetId, "checkbox", checked);
      }
      applied++;
      continue;
    }

    if (field.kind === "radio" && field.radioOptions) {
      const chosen = validated.value as string;
      for (const opt of field.radioOptions) {
        const isSelected = chosen !== "" && opt.buttonValue === chosen;
        capturePrior(opt.widgetId, "radio", field.currentValue === opt.buttonValue);
        storage.setValue(opt.widgetId, { value: isSelected });
        syncRenderedWidget(container, opt.widgetId, "radio", isSelected);
      }
      applied++;
      continue;
    }

    if (field.kind === "choice") {
      const storedValue = field.multiSelect
        ? (validated.value as string[])
        : ((validated.value as string) || null);
      for (const widgetId of field.widgetIds) {
        capturePrior(widgetId, "choice", field.currentValue);
        storage.setValue(widgetId, { value: storedValue });
        syncRenderedWidget(container, widgetId, "choice", validated.value);
      }
      applied++;
    }
  }

  return {
    applied,
    snapshot: { appliedAt: Date.now(), fieldCount: applied, entries },
  };
}

export function undoFormFill(
  pdf: PDFDocumentProxy,
  container: HTMLElement | null,
  snapshot: FillUndoSnapshot,
): void {
  const storage = pdf.annotationStorage;
  for (const entry of snapshot.entries) {
    if (entry.hadPrior && entry.priorValue && typeof entry.priorValue === "object") {
      const restored = cloneStorageEntry(entry.priorValue) as { value?: unknown };
      storage.setValue(entry.widgetId, restored);
      const domVal = restored.value === undefined || restored.value === null
        ? (entry.domKind === "checkbox" || entry.domKind === "radio" ? false : "")
        : (restored.value as string | boolean | string[]);
      syncRenderedWidget(container, entry.widgetId, entry.domKind, domVal);
    } else {
      storage.remove(entry.widgetId);
      syncRenderedWidget(container, entry.widgetId, entry.domKind, entry.initialPdfValue);
    }
  }
}

export interface PrintedFormMarkup {
  addFormFreeTextBatch(items: FormFreeTextItem[]): Promise<string[]>;
  removeBatch(markIds: string[]): Promise<void>;
}

/** Converts selected printed/flat-form fills into positioned FreeText items (auto-sized text or centered checkmarks). */
export function buildPrintedFreeTextItems(fields: FormField[], fills: ProposedFill[]): FormFreeTextItem[] {
  const fieldById = new Map(fields.map(f => [f.id, f]));
  const items: FormFreeTextItem[] = [];

  for (const fill of fills) {
    if (!fill.selected) continue;
    const field = fieldById.get(fill.fieldId);
    if (!field || field.source !== "printed" || field.readOnly || field.kind === "signature") continue;
    const [x1, y1, x2, y2] = field.rect;
    const width = Math.max(8, x2 - x1);
    const height = Math.max(8, y2 - y1);

    if (field.kind === "checkbox") {
      if (!fill.value) continue;
      const fontSize = Math.max(8, Math.min(13, Math.round(Math.min(width, height) * 0.85)));
      const insetX = Math.max(0, (width - fontSize * 0.7) / 2);
      const insetY = Math.max(0, (height - fontSize) / 2);
      items.push({
        page: Math.max(0, field.page - 1),
        rect: [x1 + insetX, y1 + insetY, Math.max(x2, x1 + insetX + fontSize), Math.max(y2, y1 + insetY + fontSize)],
        value: "✓",
        fontSize,
      });
      continue;
    }

    const raw = Array.isArray(fill.value) ? fill.value.join(", ") : String(fill.value ?? "");
    const value = clampToField(raw.trim(), field);
    if (!value) continue;
    const fontSize = Math.max(8, Math.min(13, Math.round(height * 0.62)));
    items.push({
      page: Math.max(0, field.page - 1),
      rect: [x1, y1, x2, Math.max(y2, y1 + fontSize + 4)],
      value,
      fontSize,
    });
  }

  return items;
}

export async function applyPrintedFormFills(
  markup: PrintedFormMarkup,
  fields: FormField[],
  fills: ProposedFill[],
): Promise<string[]> {
  const items = buildPrintedFreeTextItems(fields, fills);
  if (!items.length) return [];
  return markup.addFormFreeTextBatch(items);
}

export async function undoFormFillAll(
  pdf: PDFDocumentProxy,
  container: HTMLElement | null,
  markup: PrintedFormMarkup | null,
  snapshot: FillUndoSnapshot,
): Promise<void> {
  if (snapshot.entries.length) {
    undoFormFill(pdf, container, snapshot);
  }
  if (markup && snapshot.printedMarkIds?.length) {
    await markup.removeBatch(snapshot.printedMarkIds);
  }
}

export function pulseFieldOnPage(container: HTMLElement | null, field: FormField): boolean {
  if (!container) return false;
  for (const widgetId of field.widgetIds) {
    const el = container.querySelector<HTMLElement>(`.annotationLayer [data-element-id="${escapeSelector(widgetId)}"]`);
    if (!el) continue;
    const host = el.closest<HTMLElement>("section") ?? el;
    host.scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
    host.classList.remove("folio-field-pulse");
    // Force reflow so repeated clicks replay the animation.
    void host.offsetWidth;
    host.classList.add("folio-field-pulse");
    window.setTimeout(() => host.classList.remove("folio-field-pulse"), 1600);
    return true;
  }
  return false;
}
