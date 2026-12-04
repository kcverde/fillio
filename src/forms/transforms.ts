import type { FormField, TransformName } from "./types";

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

interface ParsedDate {
  year: number;
  month: number;
  day: number;
}

function validDate(year: number, month: number, day: number): ParsedDate | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return { year, month, day };
}

export function parseDateParts(raw: string): ParsedDate | null {
  const text = raw.trim();
  if (!text) return null;

  // ISO: YYYY-MM-DD or YYYY/MM/DD
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(text);
  if (match) return validDate(Number(match[1]), Number(match[2]), Number(match[3]));

  // Dotted European style: DD.MM.YYYY
  match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text);
  if (match) return validDate(Number(match[3]), Number(match[2]), Number(match[1]));

  // Slash or hyphen: MM/DD/YYYY (fall back to DD/MM/YYYY if first number > 12)
  match = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(text);
  if (match) {
    const a = Number(match[1]), b = Number(match[2]), year = Number(match[3]);
    if (a > 12 && b <= 12) return validDate(year, b, a);
    return validDate(year, a, b);
  }

  // "Month D, YYYY" (e.g. "March 5, 1990" or "Mar 5 1990")
  match = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(text);
  if (match) {
    const month = MONTHS[match[1].toLowerCase()];
    if (month) return validDate(Number(match[3]), month, Number(match[2]));
  }

  // "D Month YYYY" (e.g. "5 March 1990")
  match = /^(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(text);
  if (match) {
    const month = MONTHS[match[2].toLowerCase()];
    if (month) return validDate(Number(match[3]), month, Number(match[1]));
  }

  return null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

export function applyTransform(value: string, transform?: TransformName): string {
  if (!transform) return value;
  const trimmed = value.trim();
  switch (transform) {
    case "uppercase":
      return value.toUpperCase();
    case "lowercase":
      return value.toLowerCase();
    case "date_mmddyyyy": {
      const parts = parseDateParts(trimmed);
      return parts ? `${pad2(parts.month)}/${pad2(parts.day)}/${parts.year}` : trimmed;
    }
    case "date_ddmmyyyy": {
      const parts = parseDateParts(trimmed);
      return parts ? `${pad2(parts.day)}/${pad2(parts.month)}/${parts.year}` : trimmed;
    }
    case "date_iso": {
      const parts = parseDateParts(trimmed);
      return parts ? `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}` : trimmed;
    }
    case "phone_digits":
      return trimmed.replace(/\D+/g, "");
    case "phone_us": {
      let digits = trimmed.replace(/\D+/g, "");
      if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
      if (digits.length === 10) return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
      return trimmed;
    }
    case "ssn_dashed": {
      const digits = trimmed.replace(/\D+/g, "");
      if (digits.length === 9) return `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
      return trimmed;
    }
    case "ssn_last4": {
      const digits = trimmed.replace(/\D+/g, "");
      return digits.length >= 4 ? digits.slice(-4) : trimmed;
    }
    case "split_first": {
      const tokens = trimmed.split(/\s+/).filter(Boolean);
      return tokens[0] ?? "";
    }
    case "split_last": {
      const tokens = trimmed.split(/\s+/).filter(Boolean);
      return tokens.length > 1 ? tokens[tokens.length - 1] : (tokens[0] ?? "");
    }
  }
}

export function inferTransformForField(field: FormField, entryKey: string): TransformName | undefined {
  const hint = `${field.label} ${field.alternativeText} ${field.nearbyText} ${field.fieldName}`.toLowerCase();

  if (entryKey === "ssn" || entryKey === "tax_id" || /\b(ssn|social security)\b/.test(hint)) {
    if (field.maxLen === 4 || /\blast\s*4\b|\blast four\b/.test(hint)) return "ssn_last4";
    if (field.comb || field.maxLen === 9) return "phone_digits";
    if (/\b\d{3}-\d{2}-\d{4}\b|xxx-xx-xxxx|with dashes|hyphen/.test(hint)) return "ssn_dashed";
  }

  if (entryKey.includes("date") || entryKey === "dob" || /\b(date|dob|birth)\b/.test(hint)) {
    if (/yyyy[-/]mm[-/]dd|\biso\b/.test(hint)) return "date_iso";
    if (/dd[-/.]mm[-/.]yyyy|d\/m\/y/.test(hint)) return "date_ddmmyyyy";
    if (/mm[-/.]dd[-/.]yyyy|m\/d\/y/.test(hint)) return "date_mmddyyyy";
  }

  if (entryKey === "phone" || entryKey.includes("phone") || entryKey.includes("mobile") || entryKey.includes("fax")) {
    if (field.comb || field.maxLen === 10 || /\bdigits only\b|\bno dashes\b/.test(hint)) return "phone_digits";
    if (/\(\d{3}\)|\bxxx\)/.test(hint)) return "phone_us";
  }

  if (/\b(uppercase|all caps|capital letters|block letters)\b/.test(hint)) return "uppercase";

  return undefined;
}

export function clampToField(value: string, field: FormField): string {
  let result = field.comb ? value.replace(/\s+/g, "") : value;
  if (typeof field.maxLen === "number" && field.maxLen > 0 && result.length > field.maxLen) {
    result = result.slice(0, field.maxLen);
  }
  return result;
}
