import { sensitiveByDefault, vaultKey } from "../vault/store";
import type { VaultCategory } from "../vault/types";
import { humanizeFieldName } from "./acroForm";
import { normalizePhrase } from "./localMatch";
import { parseDateParts } from "./transforms";

export interface FieldClassification {
  category: VaultCategory;
  key: string;
  label: string;
  sensitive: boolean;
  confidence: "high" | "medium" | "low";
  crypticLabel: boolean;
}

interface LabelRule {
  pattern: RegExp;
  category: VaultCategory;
  key: string;
  label: string;
  sensitive?: boolean;
}

const LABEL_RULES: LabelRule[] = [
  // Sensitive IDs & financial first so they are never misclassified as generic custom fields.
  { pattern: /\b(ssn|social security|ss number)\b/, category: "ids", key: "ssn", label: "SSN", sensitive: true },
  { pattern: /\b(ein|tin|tax id|taxpayer id|federal tax|vat number|vat)\b/, category: "ids", key: "tax_id", label: "Tax ID", sensitive: true },
  { pattern: /\b(passport)\b/, category: "ids", key: "passport_number", label: "Passport number", sensitive: true },
  { pattern: /\b(driver'?s? license|dl number|license number|state id|national id)\b/, category: "ids", key: "drivers_license", label: "Driver's license", sensitive: true },
  { pattern: /\b(routing number|aba routing|aba number|sort code)\b/, category: "financial", key: "routing_number", label: "Routing number", sensitive: true },
  { pattern: /\b(account number|bank account|iban|swift|bic|credit card|card number|cvv|security code)\b/, category: "financial", key: "account_number", label: "Account number", sensitive: true },
  { pattern: /\b(bank name|financial institution)\b/, category: "financial", key: "bank_name", label: "Bank name", sensitive: true },
  { pattern: /\b(policy number|member id|medicare|medicaid|insurance id|group number|patient id)\b/, category: "medical", key: "policy_number", label: "Insurance ID", sensitive: true },
  { pattern: /\b(emergency contact)\b/, category: "medical", key: "emergency_contact", label: "Emergency contact" },

  // Identity
  { pattern: /\b(first name|given name|forename|fname)\b/, category: "identity", key: "first_name", label: "First name" },
  { pattern: /\b(middle name|middle initial|mname)\b/, category: "identity", key: "middle_name", label: "Middle name" },
  { pattern: /\b(last name|family name|surname|lname)\b/, category: "identity", key: "last_name", label: "Last name" },
  { pattern: /\b(full name|your name|applicant name|print name|printed name|legal name)\b/, category: "identity", key: "full_name", label: "Full name" },

  // Dates
  { pattern: /\b(date of birth|birth date|birthdate|dob|born on)\b/, category: "dates", key: "date_of_birth", label: "Date of birth" },

  // Contact
  { pattern: /\b(e ?mail|email address)\b/, category: "contact", key: "email", label: "Email" },
  { pattern: /\b(phone|telephone|mobile|cell|tel|direct line|fax)\b/, category: "contact", key: "phone", label: "Phone" },
  { pattern: /\b(website|web site|url|homepage)\b/, category: "contact", key: "website", label: "Website" },

  // Address
  { pattern: /\b(street line 2|address line 2|apt|suite|apartment|unit)\b/, category: "address", key: "street_line2", label: "Address line 2" },
  { pattern: /\b(street address|street line 1|address line 1|mailing address|home address|number and street|street)\b/, category: "address", key: "street_line1", label: "Street address" },
  { pattern: /\b(full address|complete address|residential address)\b/, category: "address", key: "full_address", label: "Full address" },
  { pattern: /\b(city|town|municipality)\b/, category: "address", key: "city", label: "City" },
  { pattern: /\b(state|province|region)\b/, category: "address", key: "state", label: "State" },
  { pattern: /\b(zip|zip code|postal code|postcode)\b/, category: "address", key: "postal_code", label: "Postal code" },
  { pattern: /\b(country|nation)\b/, category: "address", key: "country", label: "Country" },

  // Work
  { pattern: /\b(company|business name|organization|employer|firm)\b/, category: "work", key: "company", label: "Company" },
  { pattern: /\b(job title|occupation|position|role)\b/, category: "work", key: "job_title", label: "Job title" },
];

const SENSITIVE_KEYWORD_RE = /\b(ssn|social security|ein|tin|tax id|passport|driver'?s? license|license no|routing|iban|swift|bank account|account no|account number|credit card|card number|cvv|pin|password|secret|medicare|medicaid|policy no|policy number|member id|national id)\b/i;
const OPAQUE_LABEL_RE = /^(f\d+[_-]?\d*|text\s*\d*|field\s*\d*|check\s*box\s*\d*|radio\s*\d*|combo\s*\d*|dropdown\s*\d*|btn\s*\d*|tx\s*\d*|c\d+[_-]?\d*|form field|entry)$/i;

export function isCrypticLabel(label: string, fieldName: string): boolean {
  const clean = label.trim();
  if (!clean) return true;
  if (OPAQUE_LABEL_RE.test(clean)) return true;
  // Unreadable codes with underscores/digits like `p1_sec2_q4`
  if (/^[a-z0-9_-]{2,}$/i.test(clean) && /\d/.test(clean) && /[_-]/.test(clean)) return true;
  if (clean.toLowerCase() === fieldName.toLowerCase() && /\[\d+\]|\./.test(fieldName)) return true;
  return false;
}

function titleCase(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function detectByValuePattern(value: string, labelHint: string): Omit<FieldClassification, "crypticLabel"> | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  // SSN: 123-45-6789
  if (/^\d{3}-\d{2}-\d{4}$/.test(trimmed)) {
    return { category: "ids", key: "ssn", label: "SSN", sensitive: true, confidence: "high" };
  }
  // EIN: 12-3456789
  if (/^\d{2}-\d{7}$/.test(trimmed)) {
    return { category: "ids", key: "tax_id", label: "Tax ID", sensitive: true, confidence: "high" };
  }
  // Credit card / 13-19 digit PAN with optional spaces or hyphens
  const compactDigits = trimmed.replace(/[\s-]+/g, "");
  if (/^\d{13,19}$/.test(compactDigits) && /\d{4}[\s-]?\d{4}/.test(trimmed)) {
    return { category: "financial", key: "account_number", label: "Card or account number", sensitive: true, confidence: "high" };
  }
  // IBAN (e.g. DE89370400440532013000)
  if (/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(trimmed.replace(/\s+/g, ""))) {
    return { category: "financial", key: "account_number", label: "IBAN", sensitive: true, confidence: "high" };
  }
  // Email address
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed)) {
    return { category: "contact", key: "email", label: "Email", sensitive: false, confidence: "high" };
  }
  // URL / website
  if (/^(?:https?:\/\/|www\.)\S+\.\S+$/i.test(trimmed)) {
    return { category: "contact", key: "website", label: "Website", sensitive: false, confidence: "high" };
  }
  // Date value
  if (parseDateParts(trimmed)) {
    const isDob = /\b(birth|dob)\b/i.test(labelHint);
    return {
      category: "dates",
      key: isDob ? "date_of_birth" : (vaultKey(labelHint) || "date"),
      label: isDob ? "Date of birth" : (labelHint ? titleCase(labelHint) : "Date"),
      sensitive: false,
      confidence: "high",
    };
  }
  // Phone number (formatted or +international, 7-15 digits, excluding plain 5-digit ZIPs and dates)
  if (/^[+(\d][\d\s().-]{6,22}\d$/.test(trimmed)) {
    const digits = trimmed.replace(/\D+/g, "");
    const looksLikePhoneFormat = /[()+.-]|\s/.test(trimmed) || trimmed.startsWith("+");
    if (digits.length >= 10 && digits.length <= 15 && looksLikePhoneFormat) {
      return { category: "contact", key: "phone", label: "Phone", sensitive: false, confidence: "high" };
    }
  }
  // US 5-digit or 9-digit ZIP when label mentions zip/postal or is cryptic
  if (/^\d{5}(?:-\d{4})?$/.test(trimmed) && (/\b(zip|postal)\b/i.test(labelHint) || !labelHint)) {
    return { category: "address", key: "postal_code", label: "Postal code", sensitive: false, confidence: "medium" };
  }

  return null;
}

/**
 * Classifies a manually entered form field locally (100% offline) using deterministic
 * label + value regex heuristics and automatic sensitivity detection.
 */
export function classifyCapturedField(input: {
  fieldName: string;
  label: string;
  alternativeText?: string;
  nearbyText?: string;
  value: string;
}): FieldClassification {
  const rawLabel = (input.label || input.alternativeText || humanizeFieldName(input.fieldName) || "").trim();
  const cryptic = isCrypticLabel(rawLabel, input.fieldName);
  const searchCorpus = normalizePhrase(
    [input.alternativeText, input.label, humanizeFieldName(input.fieldName), input.nearbyText].filter(Boolean).join(" "),
  );
  const sensitiveHint = SENSITIVE_KEYWORD_RE.test(searchCorpus);

  // 1. Check label/fieldName rules first when we have a clear semantic label.
  for (const rule of LABEL_RULES) {
    if (rule.pattern.test(searchCorpus)) {
      return {
        category: rule.category,
        key: rule.key,
        label: rule.label,
        sensitive: Boolean(rule.sensitive) || sensitiveHint || sensitiveByDefault(rule.category),
        confidence: "high",
        crypticLabel: cryptic,
      };
    }
  }

  // 2. Check deterministic value patterns (SSN, EIN, email, phone, URL, date, IBAN, ZIP).
  const byValue = detectByValuePattern(input.value, cryptic ? "" : rawLabel);
  if (byValue) {
    return {
      ...byValue,
      sensitive: byValue.sensitive || sensitiveHint || sensitiveByDefault(byValue.category),
      crypticLabel: cryptic,
    };
  }

  // 3. Fallback: preserve readable label as a custom entry.
  const fallbackLabel = titleCase(rawLabel || humanizeFieldName(input.fieldName) || "Form detail");
  const fallbackKey = vaultKey(fallbackLabel) || "custom_detail";
  const category: VaultCategory = sensitiveHint ? "ids" : "custom";
  return {
    category,
    key: fallbackKey,
    label: fallbackLabel,
    sensitive: sensitiveHint || sensitiveByDefault(category),
    confidence: cryptic ? "low" : "medium",
    crypticLabel: cryptic,
  };
}
