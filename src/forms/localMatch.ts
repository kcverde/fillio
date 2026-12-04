import { deriveComposites } from "../vault/store";
import type { VaultData, VaultEntry } from "../vault/types";
import { hasNonEmptyValue, humanizeFieldName } from "./acroForm";
import { applyTransform, clampToField, inferTransformForField } from "./transforms";
import type { ChoiceOption, FillConfidence, FormField, ProposedFill, RadioOption, TransformName } from "./types";

export interface VaultCandidate {
  id: string;
  profileId: string;
  profileName: string;
  category: VaultEntry["category"];
  key: string;
  label: string;
  value: string;
  aliases: string[];
  sensitive: boolean;
  derived?: boolean;
}

const US_STATES: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO",
  connecticut: "CT", delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS", kentucky: "KY",
  louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI", minnesota: "MN",
  mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH",
  "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
  ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC",
  "south dakota": "SD", tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA",
  washington: "WA", "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};
const US_STATE_NAMES: Record<string, string> = Object.fromEntries(
  Object.entries(US_STATES).map(([name, abbr]) => [abbr.toLowerCase(), name]),
);

const CANONICAL_SYNONYMS: Record<string, string[]> = {
  first_name: ["first name", "given name", "forename", "fname", "first"],
  middle_name: ["middle name", "middle initial", "mname"],
  last_name: ["last name", "family name", "surname", "lname"],
  full_name: ["full name", "your name", "applicant name", "print name", "printed name", "legal name", "name"],
  date_of_birth: ["date of birth", "birth date", "birthdate", "dob", "born on"],
  email: ["email", "e-mail", "email address", "e-mail address"],
  phone: ["phone", "phone number", "telephone", "telephone number", "mobile", "mobile number", "cell phone", "daytime phone"],
  street_line1: ["street address", "street line 1", "address line 1", "street", "mailing address", "home address", "address 1", "number and street"],
  street_line2: ["address line 2", "street line 2", "apt", "suite", "apartment", "unit", "apt suite", "address 2"],
  city: ["city", "town", "municipality", "city or town"],
  state: ["state", "province", "state or province", "region", "state province"],
  postal_code: ["zip", "zip code", "postal code", "postcode", "zip postal code"],
  country: ["country", "country of residence", "nation"],
  full_address: ["full address", "complete address", "residential address", "address"],
  company: ["company", "company name", "business name", "organization", "employer", "employer name", "firm"],
  job_title: ["job title", "title", "occupation", "position", "role"],
  tax_id: ["tax id", "ein", "tin", "taxpayer identification number", "federal tax id", "vat", "vat number"],
  ssn: ["ssn", "social security", "social security number", "ss number"],
  passport_number: ["passport", "passport number", "passport no"],
  drivers_license: ["driver license", "drivers license", "driver's license", "license number", "dl number"],
  bank_name: ["bank name", "financial institution"],
  routing_number: ["routing number", "aba routing", "aba number"],
  account_number: ["account number", "bank account", "bank account number"],
  website: ["website", "web site", "url", "homepage"],
  emergency_contact: ["emergency contact", "emergency contact name", "in case of emergency"],
};

export function normalizePhrase(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildVaultCandidates(vault: VaultData, profileIds: string[]): VaultCandidate[] {
  const profilesById = new Map(vault.profiles.map(p => [p.id, p]));
  const selectedIds = profileIds.length
    ? profileIds.filter(id => profilesById.has(id))
    : vault.profiles.filter(p => p.isDefault).map(p => p.id);
  const activeIds = selectedIds.length ? selectedIds : vault.profiles.slice(0, 1).map(p => p.id);

  const candidates: VaultCandidate[] = [];
  for (const profileId of activeIds) {
    const profile = profilesById.get(profileId);
    if (!profile) continue;
    const entries = vault.entries.filter(e => e.profileId === profileId && e.value.trim().length > 0);
    for (const entry of entries) {
      candidates.push({
        id: entry.id,
        profileId,
        profileName: profile.name,
        category: entry.category,
        key: entry.key,
        label: entry.label,
        value: entry.value,
        aliases: entry.aliases,
        sensitive: entry.sensitive || entry.category === "ids" || entry.category === "financial",
      });
    }

    // Add virtual composites (full_name, full_address) when not explicitly stored.
    const existingKeys = new Set(entries.map(e => e.key));
    for (const comp of deriveComposites(vault.entries, profileId)) {
      if (existingKeys.has(comp.key)) continue;
      candidates.push({
        id: `derived:${profileId}:${comp.key}`,
        profileId,
        profileName: profile.name,
        category: comp.key === "full_name" ? "identity" : "address",
        key: comp.key,
        label: comp.key === "full_name" ? "Full name" : "Full address",
        value: comp.value,
        aliases: [],
        sensitive: comp.sensitive,
        derived: true,
      });
    }

    // Also synthesize first_name / last_name when only full_name was saved.
    const fullName = entries.find(e => e.key === "full_name");
    if (fullName) {
      if (!existingKeys.has("first_name")) {
        const first = applyTransform(fullName.value, "split_first");
        if (first) {
          candidates.push({
            id: `derived:${profileId}:first_name`,
            profileId,
            profileName: profile.name,
            category: "identity",
            key: "first_name",
            label: "First name",
            value: first,
            aliases: [],
            sensitive: fullName.sensitive,
            derived: true,
          });
        }
      }
      if (!existingKeys.has("last_name")) {
        const last = applyTransform(fullName.value, "split_last");
        if (last && last !== applyTransform(fullName.value, "split_first")) {
          candidates.push({
            id: `derived:${profileId}:last_name`,
            profileId,
            profileName: profile.name,
            category: "identity",
            key: "last_name",
            label: "Last name",
            value: last,
            aliases: [],
            sensitive: fullName.sensitive,
            derived: true,
          });
        }
      }
    }
  }
  return candidates;
}

export function matchChoiceValue(raw: string, options: ChoiceOption[]): string | null {
  const needle = normalizePhrase(raw);
  if (!needle) return null;
  const stateAbbr = US_STATES[needle]?.toLowerCase();
  const stateFull = US_STATE_NAMES[needle];
  const variants = new Set([needle, ...(stateAbbr ? [stateAbbr] : []), ...(stateFull ? [stateFull] : [])]);

  for (const opt of options) {
    if (variants.has(normalizePhrase(opt.exportValue)) || variants.has(normalizePhrase(opt.displayValue))) {
      return opt.exportValue;
    }
  }
  // Prefix/contains fallback when unambiguous
  const partial = options.filter(opt => {
    const exp = normalizePhrase(opt.exportValue);
    const disp = normalizePhrase(opt.displayValue);
    return (exp && (exp === needle || disp === needle))
      || (needle.length >= 3 && (disp.includes(needle) || needle.includes(disp)));
  });
  return partial.length === 1 ? partial[0].exportValue : null;
}

export function matchRadioValue(raw: string, options: RadioOption[]): string | null {
  const needle = normalizePhrase(raw);
  if (!needle) return null;
  for (const opt of options) {
    if (normalizePhrase(opt.buttonValue) === needle || normalizePhrase(opt.label) === needle) {
      return opt.buttonValue;
    }
  }
  const yes = /^(yes|true|1|y)$/.test(needle);
  const no = /^(no|false|0|n)$/.test(needle);
  if (yes || no) {
    const target = yes ? "yes" : "no";
    const match = options.find(opt => normalizePhrase(opt.label) === target || normalizePhrase(opt.buttonValue) === target);
    if (match) return match.buttonValue;
  }
  return null;
}

function parseBooleanValue(raw: string): boolean | null {
  const needle = normalizePhrase(raw);
  if (/^(true|yes|y|1|checked|on)$/.test(needle)) return true;
  if (/^(false|no|n|0|unchecked|off)$/.test(needle)) return false;
  return null;
}

function candidateTerms(candidate: VaultCandidate): { exact: string[]; synonyms: string[] } {
  const exact = new Set<string>();
  const keyPhrase = normalizePhrase(candidate.key.replaceAll("_", " "));
  const labelPhrase = normalizePhrase(candidate.label);
  if (keyPhrase) exact.add(keyPhrase);
  if (labelPhrase) exact.add(labelPhrase);
  for (const alias of candidate.aliases) {
    const norm = normalizePhrase(alias);
    if (norm) exact.add(norm);
  }
  const synonyms = (CANONICAL_SYNONYMS[candidate.key] ?? []).map(normalizePhrase).filter(Boolean);
  return { exact: [...exact], synonyms };
}

function scoreFieldAgainstCandidate(field: FormField, candidate: VaultCandidate): { score: number; confidence: FillConfidence; reason: string } | null {
  // Never match freeform notes blindly in offline keyword mode; AI mapping handles notes.
  if (candidate.category === "notes") return null;

  const { exact, synonyms } = candidateTerms(candidate);
  const primaryStrings = [
    normalizePhrase(field.alternativeText),
    normalizePhrase(field.label),
    normalizePhrase(humanizeFieldName(field.fieldName)),
  ].filter(Boolean);
  const contextString = normalizePhrase(field.nearbyText);

  // Prevent generic "name" from stealing specific company/bank/emergency-contact fields.
  const isSpecificOtherName = (text: string) =>
    candidate.key === "full_name" && /\b(company|business|employer|bank|emergency|spouse|child|mother|father|maiden|street|city|state|country|school|doctor|physician|beneficiary|organization)\b/.test(text);

  // Prevent generic "address" from matching email address.
  const isEmailMismatch = (text: string) =>
    (candidate.key === "full_address" || candidate.key === "street_line1") && /\b(e ?mail|web|url)\b/.test(text);

  for (const fieldText of primaryStrings) {
    if (isSpecificOtherName(fieldText) || isEmailMismatch(fieldText)) continue;
    for (const term of exact) {
      if (fieldText === term) {
        return { score: 100, confidence: "high", reason: `Exact match for ${candidate.label}` };
      }
    }
    for (const syn of synonyms) {
      if (fieldText === syn) {
        return { score: 92, confidence: "high", reason: `Matched ${candidate.label}` };
      }
    }
  }

  // Phrase boundary match inside primary label/tooltip (e.g., "Applicant First Name", "Date of Birth (MM/DD/YYYY)").
  for (const fieldText of primaryStrings) {
    if (isSpecificOtherName(fieldText) || isEmailMismatch(fieldText)) continue;
    for (const term of [...exact, ...synonyms]) {
      if (term.length < 4) continue;
      // Avoid matching bare "name" or "address" or "title" as a substring of something unrelated.
      if (term === "name" || term === "address" || term === "title" || term === "first" || term === "last") continue;
      const padded = ` ${fieldText} `;
      if (padded.includes(` ${term} `)) {
        const specificity = term.includes(" ") ? 84 : 76;
        return { score: specificity, confidence: specificity >= 80 ? "high" : "medium", reason: `Matched "${term}"` };
      }
    }
  }

  // Fallback to nearby spatial text for opaque field names.
  if (contextString && !isSpecificOtherName(contextString) && !isEmailMismatch(contextString)) {
    for (const term of [...exact, ...synonyms]) {
      if (term.length < 5) continue;
      if (term === "name" || term === "address" || term === "title") continue;
      if (` ${contextString} `.includes(` ${term} `)) {
        return { score: 65, confidence: "medium", reason: `Matched nearby label "${term}"` };
      }
    }
  }

  return null;
}

export function resolveCandidateValueForField(
  field: FormField,
  candidate: VaultCandidate,
  explicitTransform?: TransformName,
): { value: string | boolean | string[]; transform?: TransformName } | null {
  if (field.kind === "text") {
    const transform = explicitTransform ?? inferTransformForField(field, candidate.key);
    const transformed = applyTransform(candidate.value, transform);
    const clamped = clampToField(transformed, field);
    if (!clamped) return null;
    return { value: clamped, transform };
  }
  if (field.kind === "choice" && field.options?.length) {
    const matched = matchChoiceValue(candidate.value, field.options);
    if (matched === null) return null;
    return { value: field.multiSelect ? [matched] : matched };
  }
  if (field.kind === "radio" && field.radioOptions?.length) {
    const matched = matchRadioValue(candidate.value, field.radioOptions);
    if (matched === null) return null;
    return { value: matched };
  }
  if (field.kind === "checkbox") {
    const parsed = parseBooleanValue(candidate.value);
    if (parsed !== null) return { value: parsed };
    if (field.exportValue && normalizePhrase(candidate.value) === normalizePhrase(field.exportValue)) {
      return { value: true };
    }
    return null;
  }
  return null;
}

export function matchFieldsLocally(fields: FormField[], vault: VaultData, profileIds: string[]): ProposedFill[] {
  const candidates = buildVaultCandidates(vault, profileIds);
  if (!candidates.length) return [];

  const proposals: ProposedFill[] = [];
  for (const field of fields) {
    if (field.readOnly || field.kind === "signature") continue;
    let best: { candidate: VaultCandidate; score: number; confidence: FillConfidence; reason: string; resolved: { value: string | boolean | string[]; transform?: TransformName } } | null = null;

    for (const candidate of candidates) {
      const scored = scoreFieldAgainstCandidate(field, candidate);
      if (!scored) continue;
      const resolved = resolveCandidateValueForField(field, candidate);
      if (!resolved) continue;
      // Slight preference for direct entries over derived ones on score ties.
      const tieScore = scored.score + (candidate.derived ? 0 : 1);
      if (!best || tieScore > best.score) {
        best = { candidate, score: tieScore, confidence: scored.confidence, reason: scored.reason, resolved };
      }
    }

    if (!best) continue;
    const alreadyFilled = hasNonEmptyValue(field);
    proposals.push({
      fieldId: field.id,
      value: best.resolved.value,
      source: "local",
      confidence: best.confidence,
      vaultEntryId: best.candidate.id,
      vaultLabel: `${best.candidate.label} (${best.candidate.profileName})`,
      sensitive: best.candidate.sensitive,
      protectedLocally: true,
      transform: best.resolved.transform,
      reason: best.reason,
      selected: !alreadyFilled && best.confidence !== "low",
    });
  }

  return proposals;
}
