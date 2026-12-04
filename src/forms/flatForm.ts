import { AnnotationMode, OPS, Util, type PDFPageProxy } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import type { PDFDocumentProxy } from "../pdf";
import { printedSignatureTargets } from "../printedSignatureLines";
import { vaultKey } from "../vault/store";
import type { FormField } from "./types";

interface Rule {
  left: number;
  right: number;
  y: number;
}

interface TextRun {
  text: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  fontSize: number;
}

interface VectorShapes {
  rules: Rule[];
  boxes: [number, number, number, number][];
  checkboxes: [number, number, number, number][];
}

const PAINTED = new Set<number>([
  OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill,
  OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
]);
const STROKED = new Set<number>([
  OPS.stroke, OPS.closeStroke, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
]);

const SIGNATURE_CAPTION_RE = /^(?:(?:your|applicant(?:['’]s)?|signer(?:['’]s)?|approver(?:['’]s)?|approval|authorized|witness(?:['’]s)?|client(?:['’]s)?|customer(?:['’]s)?)\s+)?(?:signature|initials|sign here|signed by|approved by)$/i;
const CHECKBOX_GLYPH_RE = /^([☐□▢⬜]|\[\s?\])$/;
const INLINE_CHECKBOX_RE = /^([☐□▢⬜]|\[\s?\])\s+(.+)$/;

function rectsOverlap(a: number[], b: number[], pad = 0): boolean {
  return a[0] < b[2] + pad && a[2] > b[0] - pad && a[1] < b[3] + pad && a[3] > b[1] - pad;
}

function overlapArea(a: number[], b: number[]): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

function cleanLabel(raw: string): string {
  return raw.replace(/^[_\s•·-]+|[:_\s]+$/g, "").replace(/\s+/g, " ").trim();
}

function isFormLabel(raw: string, maxChars = 48): boolean {
  const label = cleanLabel(raw);
  if (!label || label.length < 2 || label.length > maxChars) return false;
  if (!/[\p{L}]/u.test(label)) return false;
  if (/^_+$/.test(label)) return false;
  const words = label.split(/\s+/);
  if (words.length > 7) return false;
  // Prose sentences end in punctuation (allow common label abbreviations like "No." or "Apt.").
  if (/[!?]$/.test(label)) return false;
  if (/\.$/.test(label) && !/\b(?:no|apt|st|tel|ext|dob|inc|co|etc)\.$/i.test(label)) return false;
  if (SIGNATURE_CAPTION_RE.test(label)) return false;
  return true;
}

function extractTextRuns(items: readonly unknown[]): TextRun[] {
  const runs: TextRun[] = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || !("str" in raw)) continue;
    const item = raw as TextItem;
    const text = (item.str ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const tr = item.transform;
    // Skip rotated vertical text.
    if (tr[0] <= 0 || Math.abs(tr[1]) > 0.05) continue;
    const fontSize = Math.max(Math.hypot(tr[0], tr[1]), Math.hypot(tr[2], tr[3]), Math.abs(item.height || 0), 8);
    const x1 = tr[4];
    const y1 = tr[5];
    const width = item.width > 0 ? item.width : text.length * fontSize * 0.5;
    const height = item.height > 0 ? item.height : fontSize;
    runs.push({ text, x1, y1, x2: x1 + width, y2: y1 + height, fontSize });
  }
  return runs;
}

function joinRuns(runs: TextRun[]): string {
  return [...runs]
    .sort((a, b) => a.x1 - b.x1)
    .map(r => r.text)
    .join(" ")
    .replace(/\s+([:.,;!?])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

async function extractVectorShapes(page: PDFPageProxy): Promise<VectorShapes> {
  const { fnArray, argsArray } = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
  const [pageLeft, pageBottom, pageRight, pageTop] = page.view;
  const pageWidth = Math.max(1, pageRight - pageLeft);
  const pageHeight = Math.max(1, pageTop - pageBottom);

  const rules: Rule[] = [];
  const boxes: [number, number, number, number][] = [];
  const checkboxes: [number, number, number, number][] = [];
  const stack: number[][] = [];
  let matrix = [1, 0, 0, 1, 0, 0];

  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i];
    const args = argsArray[i];
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) {
      stack.push(matrix);
      if (op === OPS.paintFormXObjectBegin && args[0]) matrix = Util.transform(matrix, args[0]);
    } else if (op === OPS.restore || op === OPS.paintFormXObjectEnd) {
      matrix = stack.pop() ?? matrix;
    } else if (op === OPS.transform) {
      matrix = Util.transform(matrix, args);
    } else if (op === OPS.constructPath && args[2] && PAINTED.has(args[0])) {
      const bounds = [Infinity, Infinity, -Infinity, -Infinity];
      Util.axialAlignedBoundingBox(args[2], matrix, bounds);
      const [x1, y1, x2, y2] = bounds;
      if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) continue;
      const w = x2 - x1;
      const h = y2 - y1;

      if (w >= 28 && h <= 3) {
        rules.push({ left: x1, right: x2, y: (y1 + y2) / 2 });
      } else if (STROKED.has(args[0]) && w >= 6 && w <= 18 && h >= 6 && h <= 18 && Math.abs(w - h) <= 3.5) {
        checkboxes.push([x1, y1, x2, y2]);
      } else if (STROKED.has(args[0]) && w >= 55 && w <= pageWidth * 0.9 && h >= 16 && h <= Math.min(130, pageHeight * 0.35)) {
        boxes.push([x1, y1, x2, y2]);
      }
    }
  }

  return { rules, boxes, checkboxes };
}

function findSectionHeading(rect: number[], runs: TextRun[]): string {
  if (!runs.length) return "";
  const medianFont = [...runs].sort((a, b) => a.fontSize - b.fontSize)[Math.floor(runs.length / 2)]?.fontSize ?? 10;
  const candidates = runs.filter(r => {
    if (r.y1 <= rect[3] + 4 || r.y1 - rect[3] > 320) return false;
    const isLarger = r.fontSize >= medianFont * 1.15;
    const isNumbered = /^(part|section|\d+\.)\s+[A-Za-z]/i.test(r.text);
    const isCaps = r.text.length >= 4 && r.text === r.text.toUpperCase() && /[A-Z]{3}/.test(r.text);
    return isLarger || isNumbered || isCaps;
  });
  if (!candidates.length) return "";
  const closestY = Math.min(...candidates.map(r => r.y1));
  return joinRuns(candidates.filter(r => Math.abs(r.y1 - closestY) <= 6)).slice(0, 120);
}

function findAdjacentText(rect: number[], runs: TextRun[], direction: "left" | "right" | "above" | "below"): string {
  const [x1, y1, x2, y2] = rect;
  const midY = (y1 + y2) / 2;
  const band = Math.max(10, (y2 - y1) * 0.7);

  if (direction === "left") {
    const matches = runs.filter(r =>
      !/^_{3,}$/.test(r.text)
      && !CHECKBOX_GLYPH_RE.test(r.text)
      && Math.abs((r.y1 + r.y2) / 2 - midY) <= band
      && r.x2 <= x1 + 6
      && x1 - r.x2 <= 180,
    ).sort((a, b) => b.x2 - a.x2);
    const contiguous: TextRun[] = [];
    let cursor = x1;
    for (const run of matches) {
      if (cursor - run.x2 > 38 && contiguous.length > 0) break;
      if (contiguous.length === 0 && x1 - run.x2 > 42) break;
      contiguous.push(run);
      cursor = Math.min(cursor, run.x1);
    }
    return joinRuns(contiguous);
  }

  if (direction === "right") {
    const matches = runs.filter(r =>
      !/^_{3,}$/.test(r.text)
      && !CHECKBOX_GLYPH_RE.test(r.text)
      && Math.abs((r.y1 + r.y2) / 2 - midY) <= band
      && r.x1 >= x2 - 4
      && r.x1 - x2 <= 180,
    ).sort((a, b) => a.x1 - b.x1);
    const contiguous: TextRun[] = [];
    let cursor = x2;
    for (const run of matches) {
      if (run.x1 - cursor > 28 && contiguous.length > 0) break;
      if (contiguous.length === 0 && run.x1 - x2 > 30) break;
      contiguous.push(run);
      cursor = Math.max(cursor, run.x2);
    }
    return joinRuns(contiguous);
  }

  if (direction === "above") {
    const matches = runs.filter(r =>
      !/^_{3,}$/.test(r.text)
      && r.y1 >= y2 - 3
      && r.y1 - y2 <= 24
      && r.x1 >= x1 - 20
      && r.x1 <= x2 - 8,
    );
    if (!matches.length) return "";
    const minY = Math.min(...matches.map(r => r.y1));
    return joinRuns(matches.filter(r => Math.abs(r.y1 - minY) <= 6));
  }

  // below
  const matches = runs.filter(r =>
    !/^_{3,}$/.test(r.text)
    && r.y2 <= y1 + 3
    && y1 - r.y2 <= 20
    && r.x1 >= x1 - 20
    && r.x1 <= x2 - 8,
  );
  if (!matches.length) return "";
  const maxY = Math.max(...matches.map(r => r.y2));
  return joinRuns(matches.filter(r => Math.abs(r.y2 - maxY) <= 6));
}

function areaIsEmptyOfText(rect: number[], runs: TextRun[], ignoreRuns?: Set<TextRun>): boolean {
  const [x1, y1, x2, y2] = rect;
  for (const run of runs) {
    if (ignoreRuns?.has(run)) continue;
    if (/^_{3,}$/.test(run.text)) continue;
    const area = overlapArea([x1 + 2, y1 + 2, x2 - 2, y2 - 2], [run.x1, run.y1, run.x2, run.y2]);
    const runArea = Math.max(1, (run.x2 - run.x1) * (run.y2 - run.y1));
    if (area / runArea > 0.25) return false;
  }
  return true;
}

interface RawPrintedCandidate {
  kind: "text" | "checkbox";
  label: string;
  nearbyText: string;
  sectionHeading: string;
  rect: [number, number, number, number];
  priority: number;
}

async function detectPrintedFieldsOnPage(
  page: PDFPageProxy,
  pageNumber: number,
  excludedRects: number[][],
): Promise<FormField[]> {
  const [pageLeft, pageBottom, pageRight, pageTop] = page.view;
  const pageWidth = Math.max(1, pageRight - pageLeft);

  const [textContent, shapes, sigTargets] = await Promise.all([
    page.getTextContent().catch(() => ({ items: [] })),
    extractVectorShapes(page).catch(() => ({ rules: [], boxes: [], checkboxes: [] })),
    printedSignatureTargets(page).catch(() => []),
  ]);

  const runs = extractTextRuns(textContent.items);
  if (!runs.length) return [];

  const allExcluded: number[][] = [
    ...excludedRects,
    ...sigTargets.map(t => t.rect),
  ];
  const isExcluded = (rect: number[]) =>
    allExcluded.some(ex => {
      const area = overlapArea(rect, ex);
      const minArea = Math.max(1, Math.min((rect[2] - rect[0]) * (rect[3] - rect[1]), (ex[2] - ex[0]) * (ex[3] - ex[1])));
      return area / minArea > 0.25;
    });

  const candidates: RawPrintedCandidate[] = [];
  const rules: Rule[] = [...shapes.rules];

  // 1. Inline text patterns: "Label: _______" and Unicode/ASCII checkboxes ("☐ Yes", "[ ] Agree").
  for (const run of runs) {
    if (/^_{3,}$/.test(run.text)) {
      rules.push({ left: run.x1, right: run.x2, y: run.y1 - run.fontSize * 0.12 });
      continue;
    }

    const inlineUnderscore = /^([^_]+?)\s*(_{3,})\s*$/.exec(run.text);
    if (inlineUnderscore) {
      const label = cleanLabel(inlineUnderscore[1]);
      if (isFormLabel(label)) {
        const prefixRatio = inlineUnderscore[1].length / Math.max(1, run.text.length);
        const startX = run.x1 + (run.x2 - run.x1) * prefixRatio;
        const rect: [number, number, number, number] = [
          Math.max(pageLeft, startX),
          Math.max(pageBottom, run.y1 - 2),
          Math.min(pageRight, Math.max(run.x2, startX + 48)),
          Math.min(pageTop, run.y1 + Math.max(18, run.fontSize * 1.5)),
        ];
        if (!isExcluded(rect)) {
          const sectionHeading = findSectionHeading(rect, runs);
          candidates.push({
            kind: "text",
            label,
            nearbyText: [sectionHeading && `Section: ${sectionHeading}`, `Left: ${label}`].filter(Boolean).join(" | "),
            sectionHeading,
            rect,
            priority: 3,
          });
        }
      }
      continue;
    }

    const inlineBox = INLINE_CHECKBOX_RE.exec(run.text);
    if (inlineBox) {
      const label = cleanLabel(inlineBox[2]);
      if (isFormLabel(label, 64)) {
        const boxSize = Math.max(8, Math.min(15, run.fontSize));
        const rect: [number, number, number, number] = [
          Math.max(pageLeft, run.x1),
          Math.max(pageBottom, run.y1),
          Math.min(pageRight, run.x1 + boxSize),
          Math.min(pageTop, run.y1 + boxSize),
        ];
        if (!isExcluded(rect)) {
          const sectionHeading = findSectionHeading(rect, runs);
          candidates.push({
            kind: "checkbox",
            label,
            nearbyText: [sectionHeading && `Section: ${sectionHeading}`, `Right: ${label}`].filter(Boolean).join(" | "),
            sectionHeading,
            rect,
            priority: 4,
          });
        }
      }
      continue;
    }

    if (CHECKBOX_GLYPH_RE.test(run.text)) {
      const boxSize = Math.max(8, Math.min(16, run.fontSize));
      const rect: [number, number, number, number] = [
        Math.max(pageLeft, run.x1),
        Math.max(pageBottom, run.y1),
        Math.min(pageRight, run.x1 + boxSize),
        Math.min(pageTop, run.y1 + boxSize),
      ];
      const rightLabel = cleanLabel(findAdjacentText(rect, runs, "right"));
      const leftLabel = cleanLabel(findAdjacentText(rect, runs, "left"));
      const label = isFormLabel(rightLabel, 64) ? rightLabel : isFormLabel(leftLabel, 64) ? leftLabel : "";
      if (label && !isExcluded(rect)) {
        const sectionHeading = findSectionHeading(rect, runs);
        candidates.push({
          kind: "checkbox",
          label,
          nearbyText: [sectionHeading && `Section: ${sectionHeading}`, rightLabel && `Right: ${rightLabel}`, leftLabel && `Left: ${leftLabel}`].filter(Boolean).join(" | "),
          sectionHeading,
          rect,
          priority: 4,
        });
      }
    }
  }

  // 2. Vector printed checkboxes (~6-18pt squares) paired with adjacent short labels.
  for (const box of shapes.checkboxes) {
    if (isExcluded(box)) continue;
    const rightLabel = cleanLabel(findAdjacentText(box, runs, "right"));
    const leftLabel = cleanLabel(findAdjacentText(box, runs, "left"));
    const label = isFormLabel(rightLabel, 64) ? rightLabel : isFormLabel(leftLabel, 64) ? leftLabel : "";
    if (!label) continue;
    const sectionHeading = findSectionHeading(box, runs);
    candidates.push({
      kind: "checkbox",
      label,
      nearbyText: [sectionHeading && `Section: ${sectionHeading}`, rightLabel && `Right: ${rightLabel}`, leftLabel && `Left: ${leftLabel}`].filter(Boolean).join(" | "),
      sectionHeading,
      rect: box,
      priority: 4,
    });
  }

  // 3. Labeled boxes / table cells with a small top-left caption + empty interior, or empty box with left/above label.
  for (const box of shapes.boxes) {
    if (isExcluded(box)) continue;
    const [x1, y1, x2, y2] = box;
    const inside = runs.filter(r =>
      r.x1 >= x1 - 2 && r.x2 <= x2 + 4 && r.y1 >= y1 - 2 && r.y2 <= y2 + 2,
    );

    if (inside.length > 0) {
      // Check for a small caption near the top of the box leaving an empty fill area underneath.
      const topY = Math.max(...inside.map(r => r.y2));
      const topRuns = inside.filter(r => topY - r.y1 <= Math.max(16, (y2 - y1) * 0.45));
      const captionBottom = Math.min(...topRuns.map(r => r.y1));
      const lowerRuns = inside.filter(r => !topRuns.includes(r));
      const captionText = cleanLabel(joinRuns(topRuns));
      if (lowerRuns.length === 0 && captionBottom - y1 >= 11 && isFormLabel(captionText)) {
        const fillRect: [number, number, number, number] = [
          x1 + 3,
          y1 + 2,
          x2 - 3,
          Math.max(y1 + 12, captionBottom - 2),
        ];
        const sectionHeading = findSectionHeading(box, runs);
        candidates.push({
          kind: "text",
          label: captionText,
          nearbyText: [sectionHeading && `Section: ${sectionHeading}`, `Box: ${captionText}`].filter(Boolean).join(" | "),
          sectionHeading,
          rect: fillRect,
          priority: 3,
        });
      }
      continue;
    }

    // Empty box: look for a short label immediately to the left or above.
    const leftRaw = findAdjacentText(box, runs, "left");
    const aboveRaw = findAdjacentText(box, runs, "above");
    const label = isFormLabel(leftRaw) ? cleanLabel(leftRaw) : isFormLabel(aboveRaw) ? cleanLabel(aboveRaw) : "";
    if (!label) continue;
    const fillRect: [number, number, number, number] = [x1 + 3, y1 + 2, x2 - 3, y2 - 2];
    const sectionHeading = findSectionHeading(box, runs);
    candidates.push({
      kind: "text",
      label,
      nearbyText: [sectionHeading && `Section: ${sectionHeading}`, leftRaw && `Left: ${cleanLabel(leftRaw)}`, aboveRaw && `Above: ${cleanLabel(aboveRaw)}`].filter(Boolean).join(" | "),
      sectionHeading,
      rect: fillRect,
      priority: 3,
    });
  }

  // 4. Horizontal drawn rules / standalone underscore runs paired with left/above/below printed labels.
  for (const rule of rules) {
    const ruleWidth = rule.right - rule.left;
    if (ruleWidth < 28) continue;
    const fillRect: [number, number, number, number] = [
      Math.max(pageLeft, rule.left),
      Math.max(pageBottom, rule.y),
      Math.min(pageRight, rule.right),
      Math.min(pageTop, rule.y + 18),
    ];
    if (isExcluded(fillRect)) continue;
    // Skip rules that already have text sitting directly on top of them (e.g. underlined headings).
    if (!areaIsEmptyOfText(fillRect, runs)) continue;

    const leftRaw = findAdjacentText(fillRect, runs, "left");
    const aboveRaw = findAdjacentText(fillRect, runs, "above");
    const belowRaw = findAdjacentText(fillRect, runs, "below");

    // Ignore wide decorative dividers unless a clear inline label sits directly to the left.
    if (ruleWidth > pageWidth * 0.82 && !isFormLabel(leftRaw)) continue;

    const label = isFormLabel(leftRaw)
      ? cleanLabel(leftRaw)
      : isFormLabel(belowRaw)
        ? cleanLabel(belowRaw)
        : isFormLabel(aboveRaw)
          ? cleanLabel(aboveRaw)
          : "";
    if (!label) continue;

    const sectionHeading = findSectionHeading(fillRect, runs);
    candidates.push({
      kind: "text",
      label,
      nearbyText: [
        sectionHeading && `Section: ${sectionHeading}`,
        leftRaw && `Left: ${cleanLabel(leftRaw)}`,
        aboveRaw && `Above: ${cleanLabel(aboveRaw)}`,
        belowRaw && `Below: ${cleanLabel(belowRaw)}`,
      ].filter(Boolean).join(" | "),
      sectionHeading,
      rect: fillRect,
      priority: 2,
    });
  }

  // Deduplicate overlapping candidates on the same page, keeping higher-priority ones first.
  candidates.sort((a, b) => b.priority - a.priority || b.rect[3] - a.rect[3] || a.rect[0] - b.rect[0]);
  const kept: RawPrintedCandidate[] = [];
  for (const cand of candidates) {
    if (kept.some(other => rectsOverlap(cand.rect, other.rect, -2))) continue;
    kept.push(cand);
  }

  // Visual reading order: top-to-bottom (higher Y first), left-to-right.
  kept.sort((a, b) => {
    const dy = b.rect[3] - a.rect[3];
    if (Math.abs(dy) > 6) return dy;
    return a.rect[0] - b.rect[0];
  });

  return kept.map((cand, index) => {
    const id = `printed:p${pageNumber}:${index}`;
    const key = vaultKey(cand.label) || `printed_${pageNumber}_${index}`;
    return {
      id,
      widgetId: id,
      widgetIds: [id],
      fieldName: key,
      kind: cand.kind,
      source: "printed",
      page: pageNumber,
      rect: cand.rect,
      label: cand.label,
      alternativeText: "",
      nearbyText: cand.nearbyText,
      sectionHeading: cand.sectionHeading,
      readOnly: false,
      required: false,
      ...(cand.kind === "checkbox" ? { exportValue: "Yes" } : {}),
      currentValue: cand.kind === "checkbox" ? false : "",
    };
  });
}

/**
 * Detects flat / non-interactive printed PDF form fields across the document using
 * vector geometry (drawn rules, boxes, checkboxes) and text/OCR layout.
 */
export async function extractPrintedFormFields(
  pdf: PDFDocumentProxy,
  existingAcroFields: FormField[] = [],
  maxPages = 50,
): Promise<FormField[]> {
  const byPage = new Map<number, number[][]>();
  for (const field of existingAcroFields) {
    if (!byPage.has(field.page)) byPage.set(field.page, []);
    byPage.get(field.page)!.push(field.rect);
  }

  const all: FormField[] = [];
  const limit = Math.min(pdf.numPages, maxPages);
  for (let pageNumber = 1; pageNumber <= limit; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const pageFields = await detectPrintedFieldsOnPage(page, pageNumber, byPage.get(pageNumber) ?? []);
    all.push(...pageFields);
  }
  return all;
}
