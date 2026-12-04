import { deriveComposites, putEntry, vaultKey } from "../vault/store";
import type { VaultCategory, VaultData, VaultEntry } from "../vault/types";
import { humanizeFieldName } from "./acroForm";
import { classifyCapturedField } from "./classifyField";
import { normalizePhrase } from "./localMatch";
import type { FormField, FormFieldKind } from "./types";

export interface CaptureBaseline {
  acroValues: Map<string, string>;
  freeTextIds: Set<string>;
}

export interface CapturedObservation {
  id: string;
  sourceKind: "acroform" | "freetext";
  fieldId: string;
  fieldName: string;
  label: string;
  alternativeText: string;
  nearbyText: string;
  sectionHeading: string;
  page: number;
  value: string;
  fieldKind: FormFieldKind;
  maxLen?: number;
}

export type CaptureAction = "add" | "update" | "skip";

export interface CaptureCandidate {
  id: string;
  observation: CapturedObservation;
  mode: "new" | "update";
  action: CaptureAction;
  category: VaultCategory;
  key: string;
  label: string;
  value: string;
  sensitive: boolean;
  crypticLabel: boolean;
  existingEntryId?: string;
  existingLabel?: string;
  existingValue?: string;
}

const SINGLE_CHAR_MEANINGFUL_RE = /\b(middle initial|mi\b|initial|gender|sex|grade|class|tier|code)\b/i;

export function serializeFieldValue(value: string | boolean | string[] | undefined | null): string {
  if (typeof value === "boolean") return value ? "true" : "";
  if (Array.isArray(value)) return value.map(v => String(v).trim()).filter(Boolean).join(", ");
  return typeof value === "string" ? value.trim() : "";
}

/** Captures the initial document state at open so pre-filled PDF fields aren't proposed back to the vault. */
export function createCaptureBaseline(fields: FormField[], existingFreeTextIds: Iterable<string> = []): CaptureBaseline {
  const acroValues = new Map<string, string>();
  for (const field of fields) {
    if (field.readOnly || field.kind === "signature") continue;
    acroValues.set(field.id, serializeFieldValue(field.currentValue));
  }
  return { acroValues, freeTextIds: new Set(existingFreeTextIds) };
}

/**
 * Filters out empty values, unchecked boxes, and trivial 1-character noise (while allowing
 * meaningful 1-char fields like middle initial or maxLen=1).
 */
export function isTrivialCaptureValue(obs: Pick<CapturedObservation, "value" | "fieldKind" | "label" | "fieldName" | "maxLen">): boolean {
  const value = obs.value.trim();
  if (!value) return true;
  if (obs.fieldKind === "checkbox") {
    // Generic checked/unchecked boolean ticks are rarely reusable vault facts.
    const norm = value.toLowerCase();
    if (norm === "false" || norm === "off" || norm === "true" || norm === "yes" || norm === "no") return true;
  }
  if (value.length === 1) {
    const hint = `${obs.label} ${obs.fieldName}`;
    if (obs.maxLen === 1 || SINGLE_CHAR_MEANINGFUL_RE.test(hint)) return false;
    return true;
  }
  return false;
}

function comparableValue(value: string, category: VaultCategory, key: string): string {
  const trimmed = value.trim();
  if (key === "phone" || key === "ssn" || key === "tax_id" || key === "routing_number" || key === "account_number") {
    const digits = trimmed.replace(/\D+/g, "");
    if (digits.length >= 4) return digits;
  }
  if (category === "contact" || key === "email" || key === "website") {
    return trimmed.toLowerCase();
  }
  return trimmed.replace(/\s+/g, " ").toLowerCase();
}

function observationAliases(obs: CapturedObservation): string[] {
  const raw = [
    obs.label,
    obs.alternativeText,
    humanizeFieldName(obs.fieldName),
    obs.fieldName,
  ];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    const cleaned = item.replace(/\s+/g, " ").trim();
    const norm = normalizePhrase(cleaned);
    if (!norm || norm.length < 2 || seen.has(norm)) continue;
    seen.add(norm);
    result.push(cleaned);
  }
  return result;
}

/** Merges newly observed PDF field names and nearby labels into `entry.aliases[]` for instant future local matching. */
export function buildLearnedAliases(existingAliases: string[], obs: CapturedObservation, finalLabel: string): string[] {
  const labelNorm = normalizePhrase(finalLabel);
  const seen = new Set<string>();
  const merged: string[] = [];

  const push = (raw: string) => {
    const cleaned = raw.replace(/\s+/g, " ").trim().slice(0, 120);
    const norm = normalizePhrase(cleaned);
    if (!norm || norm.length < 2 || norm === labelNorm || seen.has(norm)) return;
    seen.add(norm);
    merged.push(cleaned);
  };

  for (const alias of existingAliases) push(alias);
  for (const alias of observationAliases(obs)) push(alias);
  return merged.slice(0, 20);
}

function findMatchingVaultEntry(
  entries: VaultEntry[],
  obs: CapturedObservation,
  classifiedKey: string,
  classifiedLabel: string,
): VaultEntry | null {
  // 1. Canonical key match
  const byKey = entries.find(e => e.key === classifiedKey);
  if (byKey) return byKey;

  // 2. Learned alias match against PDF fieldName, label, or alternativeText
  const obsTerms = new Set(observationAliases(obs).map(normalizePhrase));
  const byAlias = entries.find(e => e.aliases.some(a => obsTerms.has(normalizePhrase(a))));
  if (byAlias) return byAlias;

  // 3. Normalized label match
  const labelNorm = normalizePhrase(classifiedLabel);
  if (labelNorm) {
    const byLabel = entries.find(e => normalizePhrase(e.label) === labelNorm || obsTerms.has(normalizePhrase(e.label)));
    if (byLabel) return byLabel;
  }

  return null;
}

/**
 * Diffs manually entered observations against baseline, Fillio auto-applied values, dismissals,
 * and the active vault profile to produce clean New / Update capture candidates.
 */
export function buildCaptureCandidates(params: {
  observations: CapturedObservation[];
  baseline: CaptureBaseline;
  appliedByFillio: Map<string, string>;
  dismissedIds: Set<string>;
  vault: VaultData | null;
  profileId: string | null;
}): CaptureCandidate[] {
  const { observations, baseline, appliedByFillio, dismissedIds, vault, profileId } = params;
  const profileEntries = vault && profileId
    ? vault.entries.filter(e => e.profileId === profileId)
    : [];
  const derivedComposites = vault && profileId
    ? deriveComposites(vault.entries, profileId)
    : [];

  const candidates: CaptureCandidate[] = [];
  const seenKeys = new Set<string>();

  for (const obs of observations) {
    if (dismissedIds.has(obs.id)) continue;
    const value = obs.value.trim();
    if (isTrivialCaptureValue({ ...obs, value })) continue;

    // Exclude unchanged baseline AcroForm values and untouched Fillio Auto-Fill outputs.
    if (obs.sourceKind === "acroform") {
      if ((baseline.acroValues.get(obs.fieldId) ?? "") === value) continue;
      if (appliedByFillio.get(obs.fieldId) === value) continue;
    } else if (baseline.freeTextIds.has(obs.fieldId)) {
      continue;
    }

    const classified = classifyCapturedField({
      fieldName: obs.fieldName,
      label: obs.label,
      alternativeText: obs.alternativeText,
      nearbyText: obs.nearbyText,
      value,
    });

    const valueNorm = comparableValue(value, classified.category, classified.key);

    // Skip if a derived composite (full_name / full_address) already matches this exact value.
    if (derivedComposites.some(comp => comp.key === classified.key && comparableValue(comp.value, classified.category, comp.key) === valueNorm)) {
      continue;
    }

    const existing = findMatchingVaultEntry(profileEntries, obs, classified.key, classified.label);
    if (existing) {
      if (comparableValue(existing.value, existing.category, existing.key) === valueNorm) {
        // Value already stored in this profile; no need to prompt.
        continue;
      }
      candidates.push({
        id: obs.id,
        observation: { ...obs, value },
        mode: "update",
        action: "update",
        category: existing.category,
        key: existing.key,
        label: existing.label,
        value,
        sensitive: existing.sensitive || classified.sensitive,
        crypticLabel: false,
        existingEntryId: existing.id,
        existingLabel: existing.label,
        existingValue: existing.value,
      });
      continue;
    }

    // Also skip if another entry in the same profile already holds this exact normalized value under the same category.
    if (profileEntries.some(e => e.category === classified.category && comparableValue(e.value, e.category, e.key) === valueNorm)) {
      continue;
    }

    // Deduplicate identical (key, value) pairs entered twice on the same form.
    const dedupeKey = `${classified.key}\u0000${valueNorm}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    candidates.push({
      id: obs.id,
      observation: { ...obs, value },
      mode: "new",
      action: "add",
      category: classified.category,
      key: classified.key,
      label: classified.label,
      value,
      sensitive: classified.sensitive,
      crypticLabel: classified.crypticLabel,
    });
  }

  return candidates;
}

/**
 * Applies the user's reviewed CaptureCandidate selections to a VaultData snapshot,
 * persisting learned aliases on both new and updated entries.
 */
export function applyCaptureSelections(
  vault: VaultData,
  profileId: string,
  selections: CaptureCandidate[],
  now = Date.now(),
): { nextVault: VaultData; savedCount: number } {
  let nextVault = vault;
  let savedCount = 0;

  for (const item of selections) {
    if (item.action === "skip") continue;
    const label = item.label.trim() || "Form detail";
    const value = item.value.trim();
    if (!value) continue;

    if (item.action === "update" && item.existingEntryId) {
      const existing = nextVault.entries.find(e => e.id === item.existingEntryId && e.profileId === profileId);
      if (existing) {
        const updated: VaultEntry = {
          ...existing,
          label,
          value,
          sensitive: item.sensitive,
          aliases: buildLearnedAliases(existing.aliases, item.observation, label),
          updatedAt: now,
        };
        nextVault = putEntry(nextVault, updated);
        savedCount++;
        continue;
      }
    }

    // Action === "add" (or fallback if existing entry was removed concurrently)
    const entry: VaultEntry = {
      id: crypto.randomUUID(),
      profileId,
      category: item.category,
      key: item.key || vaultKey(label) || "custom_detail",
      label,
      value,
      aliases: buildLearnedAliases([], item.observation, label),
      sensitive: item.sensitive,
      source: "captured",
      updatedAt: now,
    };
    nextVault = putEntry(nextVault, entry);
    savedCount++;
  }

  return { nextVault, savedCount };
}
