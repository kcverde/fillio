import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { PROVIDERS, savedFormStrictMode, savedGeminiMode, savedProvider, subscribeAiPreferences } from "../ai";
import { Icon } from "../icons";
import { ocrSession } from "../lib/ocr";
import type { PDFDocumentProxy } from "../pdf";
import { readSetting } from "../preferences";
import { vaultStatusText } from "../vault/store";
import type { VaultBridge, VaultData } from "../vault/types";
import { useVault } from "../vault/useVault";
import { hasNonEmptyValue, refreshFieldCurrentValues } from "./acroForm";
import { applyFormFills, applyPrintedFormFills, undoFormFillAll, type PrintedFormMarkup } from "./applyFill";
import { buildVaultCandidates, matchFieldsLocally, resolveCandidateValueForField, type VaultCandidate } from "./localMatch";
import { serializeFieldValue } from "./manualCapture";
import { clampToField } from "./transforms";
import type { FillUndoSnapshot, FormField, ProposedFill, TransformName } from "./types";

const loadVaultSnapshot = (store: VaultBridge) => store.load();

interface Props {
  pdf: PDFDocumentProxy;
  docName: string;
  fields: FormField[];
  hasAcroFields: boolean;
  includePrinted: boolean;
  detectingPrinted: boolean;
  onToggleIncludePrinted: (on: boolean) => void;
  onFieldsUpdated: (next: FormField[]) => void;
  container: HTMLElement | null;
  markup: PrintedFormMarkup | null;
  undoSnapshot: FillUndoSnapshot | null;
  onUndoSnapshot: (snapshot: FillUndoSnapshot | null) => void;
  onAppliedFills?: (applied: Map<string, string>) => void;
  onAppliedPrintedMarks?: (markIds: string[]) => void;
  onDirty: () => void;
  onFocusField: (field: FormField) => void;
  onSignField: (field: FormField) => void;
  onOpenVault: () => void;
  onOpenAiSettings: () => void;
  onClose: () => void;
}

function isProviderReady(askProvider: string, status: AiStatus | null): boolean {
  if (!status) return false;
  switch (askProvider) {
    case "chatgpt": return status.chatgpt.connected;
    case "claude": return status.claude.installed && status.claude.loggedIn;
    case "agy": return Boolean(status.agy?.installed && status.agy?.loggedIn);
    case "gemini": return status.gemini.configured;
    case "openrouter": return status.openrouter.configured;
    case "custom": return status.custom.configured;
    default: return false;
  }
}

function providerLabel(provider: keyof typeof PROVIDERS, geminiMode: "agy" | "api"): string {
  if (provider === "gemini") return geminiMode === "agy" ? "Antigravity" : "Gemini API";
  return PROVIDERS[provider];
}

async function extractPageContext(pdf: PDFDocumentProxy, fields: FormField[]): Promise<{ page: number; text: string }[]> {
  const pages = [...new Set(fields.map(f => f.page))].sort((a, b) => a - b);
  const context: { page: number; text: string }[] = [];
  for (const pageNum of pages) {
    try {
      const content = await (await pdf.getPage(pageNum)).getTextContent();
      const text = content.items
        .map(item => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : ""))
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .slice(0, 4000);
      if (text) context.push({ page: pageNum, text });
    } catch {}
  }
  return context;
}

function resolveAiMapping(
  mapping: AiFormMappingItem,
  field: FormField,
  candidatesById: Map<string, VaultCandidate>,
  strictMode: boolean,
): ProposedFill | null {
  const candidate = mapping.vaultEntryId ? candidatesById.get(mapping.vaultEntryId) : undefined;
  const alreadyFilled = hasNonEmptyValue(field);

  if (candidate) {
    const mustResolveLocally = candidate.sensitive || strictMode || mapping.value === null || mapping.value === undefined;
    if (mustResolveLocally) {
      const resolved = resolveCandidateValueForField(field, candidate, mapping.transform as TransformName | undefined);
      if (!resolved) return null;
      return {
        fieldId: field.id,
        value: resolved.value,
        source: "ai",
        confidence: mapping.confidence,
        vaultEntryId: candidate.id,
        vaultLabel: `${candidate.label} (${candidate.profileName})`,
        sensitive: candidate.sensitive,
        protectedLocally: true,
        transform: resolved.transform,
        reason: mapping.reason || `Mapped from ${candidate.label}`,
        selected: !alreadyFilled && mapping.confidence !== "low",
      };
    }

    const rawLiteral = mapping.value!;
    const literalValue: string | boolean | string[] = field.kind === "text" && typeof rawLiteral === "string"
      ? clampToField(rawLiteral, field)
      : rawLiteral;
    return {
      fieldId: field.id,
      value: literalValue,
      source: "ai",
      confidence: mapping.confidence,
      vaultEntryId: candidate.id,
      vaultLabel: `${candidate.label} (${candidate.profileName})`,
      sensitive: candidate.sensitive,
      protectedLocally: false,
      transform: mapping.transform as TransformName | undefined,
      reason: mapping.reason || `Mapped from ${candidate.label}`,
      selected: !alreadyFilled && mapping.confidence !== "low",
    };
  }

  if (mapping.value === null || mapping.value === undefined || mapping.value === "") return null;
  const value = field.kind === "text" && typeof mapping.value === "string"
    ? clampToField(mapping.value, field)
    : mapping.value;

  return {
    fieldId: field.id,
    value,
    source: "ai",
    confidence: mapping.confidence,
    protectedLocally: false,
    reason: mapping.reason || "Mapped by AI",
    selected: !alreadyFilled && mapping.confidence !== "low",
  };
}

export function FormFillPanel({
  pdf,
  docName,
  fields,
  hasAcroFields,
  includePrinted,
  detectingPrinted,
  onToggleIncludePrinted,
  onFieldsUpdated,
  container,
  markup,
  undoSnapshot,
  onUndoSnapshot,
  onAppliedFills,
  onAppliedPrintedMarks,
  onDirty,
  onFocusField,
  onSignField,
  onOpenVault,
  onOpenAiSettings,
  onClose,
}: Props) {
  const ai = window.folioDesktop?.ai;
  const { value: vaultSnapshot, error: vaultLoadError } = useVault(loadVaultSnapshot);
  const vault: VaultData | null = vaultSnapshot?.data ?? null;

  const provider = useSyncExternalStore(subscribeAiPreferences, savedProvider);
  const geminiMode = useSyncExternalStore(subscribeAiPreferences, savedGeminiMode);
  const strictMode = useSyncExternalStore(subscribeAiPreferences, savedFormStrictMode);
  const askProvider = provider === "gemini" && geminiMode === "agy" ? "agy" : provider;
  const keyRevision = useSyncExternalStore(subscribeAiPreferences, () => readSetting("folio:ai-key-revision"));
  const savedModel = useSyncExternalStore(subscribeAiPreferences, () => readSetting(`folio:ai-model:${askProvider}`) ?? "");

  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const [selectedProfileIds, setSelectedProfileIds] = useState<string[]>([]);
  const [instruction, setInstruction] = useState("");
  const [proposals, setProposals] = useState<ProposedFill[]>([]);
  const [revealedIds, setRevealedIds] = useState<Set<string>>(() => new Set());
  const [mappingBusy, setMappingBusy] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const activeMapId = useRef<string | null>(null);
  const lastMatchKey = useRef("");

  useEffect(() => {
    if (!ai) return;
    let current = true;
    void ai.status().then(next => { if (current) setAiStatus(next); }).catch(() => {});
    return () => { current = false; };
  }, [ai, keyRevision, provider, geminiMode]);

  // Cancel any in-flight AI mapping request if the panel unmounts or switches documents.
  useEffect(() => () => {
    if (activeMapId.current) void ai?.cancel(activeMapId.current);
  }, [ai, pdf]);

  // Keep selected profiles aligned with the loaded vault.
  useEffect(() => {
    if (!vault?.profiles.length) {
      setSelectedProfileIds([]);
      return;
    }
    setSelectedProfileIds(prev => {
      const valid = prev.filter(id => vault.profiles.some(p => p.id === id));
      if (valid.length) return valid;
      const def = vault.profiles.find(p => p.isDefault) ?? vault.profiles[0];
      return def ? [def.id] : [];
    });
  }, [vault]);

  const fillableFields = useMemo(
    () => fields.filter(f => !f.readOnly && f.kind !== "signature"),
    [fields],
  );
  const printedFieldCount = useMemo(
    () => fillableFields.filter(f => f.source === "printed").length,
    [fillableFields],
  );
  const signatureFields = useMemo(
    () => fields.filter(f => f.kind === "signature"),
    [fields],
  );
  const fieldById = useMemo(() => new Map(fields.map(f => [f.id, f])), [fields]);

  // Run instant offline matching when vault entries, selected profiles, or the set of form fields change.
  // Refreshing field currentValues after Apply/Undo keeps the same key so AI proposals and user edits stay intact.
  const matchKey = useMemo(() => {
    if (!vault || !selectedProfileIds.length || !fillableFields.length) return "";
    const entrySig = vault.entries.map(e => `${e.id}:${e.updatedAt}`).join(",");
    const fieldSig = fillableFields.map(f => f.id).join(",");
    return `${selectedProfileIds.join(",")}|${entrySig}|${fieldSig}`;
  }, [vault, selectedProfileIds, fillableFields]);

  useEffect(() => {
    if (!matchKey || !vault) {
      lastMatchKey.current = "";
      setProposals([]);
      return;
    }
    if (lastMatchKey.current === matchKey) return;
    lastMatchKey.current = matchKey;
    const local = matchFieldsLocally(fillableFields, vault, selectedProfileIds);
    setProposals(prev => {
      const prevById = new Map(prev.map(p => [p.fieldId, p]));
      const merged = new Map<string, ProposedFill>();
      for (const item of local) merged.set(item.fieldId, item);
      for (const [id, existing] of prevById) {
        if (existing.source === "manual" && fieldById.has(id)) {
          merged.set(id, existing);
        }
      }
      return [...merged.values()];
    });
  }, [matchKey, vault, selectedProfileIds, fillableFields, fieldById]);

  const proposalsByFieldId = useMemo(() => new Map(proposals.map(p => [p.fieldId, p])), [proposals]);
  const unmatchedFields = useMemo(
    () => fillableFields.filter(f => !proposalsByFieldId.has(f.id)),
    [fillableFields, proposalsByFieldId],
  );

  const groupedProposals = useMemo(() => {
    const groups = new Map<number, { field: FormField; proposal: ProposedFill }[]>();
    for (const proposal of proposals) {
      const field = fieldById.get(proposal.fieldId);
      if (!field) continue;
      if (!groups.has(field.page)) groups.set(field.page, []);
      groups.get(field.page)!.push({ field, proposal });
    }
    return [...groups.entries()].sort((a, b) => a[0] - b[0]);
  }, [proposals, fieldById]);

  const selectedCount = useMemo(() => proposals.filter(p => p.selected).length, [proposals]);
  const aiReady = Boolean(ai && isProviderReady(askProvider, aiStatus));

  const toggleProfile = (profileId: string) => {
    setSelectedProfileIds(prev => {
      if (prev.includes(profileId)) {
        return prev.length > 1 ? prev.filter(id => id !== profileId) : prev;
      }
      return [...prev, profileId];
    });
  };

  const updateProposal = (fieldId: string, patch: Partial<ProposedFill>) => {
    setProposals(prev => prev.map(item => (item.fieldId === fieldId ? { ...item, ...patch } : item)));
  };

  const toggleReveal = (fieldId: string) => {
    setRevealedIds(prev => {
      const next = new Set(prev);
      if (next.has(fieldId)) next.delete(fieldId);
      else next.add(fieldId);
      return next;
    });
  };

  async function resolveModelForProvider(): Promise<string> {
    if (savedModel) return savedModel;
    if (askProvider === "claude" || askProvider === "agy") return "";
    if (askProvider === "chatgpt" && ai) {
      const result = await ai.chatgptModels();
      if (result.ok && result.models?.length) return result.models[0].id;
    }
    throw new Error(`Choose a ${providerLabel(provider, geminiMode)} model in Settings before running AI form mapping.`);
  }

  async function runAiMap() {
    if (!ai || !vault || !selectedProfileIds.length || !fillableFields.length || mappingBusy) return;
    setErrorMessage("");
    setStatusMessage("");
    const requestId = crypto.randomUUID();
    activeMapId.current = requestId;
    setMappingBusy(requestId);

    try {
      const model = await resolveModelForProvider();
      const candidates = buildVaultCandidates(vault, selectedProfileIds);
      const candidatesById = new Map(candidates.map(c => [c.id, c]));

      // Defense-in-depth: redact sensitive entries (or all entries in Strict Mode) BEFORE crossing IPC.
      const vaultEntries: AiFormMapVaultEntry[] = candidates.map(c => {
        const redacted = strictMode || c.sensitive || c.category === "ids" || c.category === "financial";
        return {
          id: c.id,
          profile: c.profileName,
          category: c.category,
          key: c.key,
          label: c.label,
          aliases: c.aliases,
          sensitive: c.sensitive,
          redacted,
          ...(redacted ? {} : { value: c.value }),
        };
      });

      const pageContext = await extractPageContext(pdf, fillableFields);
      const session = ocrSession(pdf);
      const recognized = Boolean(session && (session.embedded.size > 0 || [...session.pages.values()].some(items => items.length)));

      const result = await ai.mapForm({
        id: requestId,
        provider: askProvider,
        model,
        documentName: docName,
        recognized,
        strictMode,
        instruction: instruction.trim() || undefined,
        fields: fillableFields.map(f => ({
          id: f.id,
          fieldName: f.fieldName,
          kind: f.kind,
          page: f.page,
          label: f.label,
          alternativeText: f.alternativeText,
          nearbyText: f.nearbyText,
          sectionHeading: f.sectionHeading,
          readOnly: f.readOnly,
          required: f.required,
          maxLen: f.maxLen,
          multiLine: f.multiLine,
          comb: f.comb,
          exportValue: f.exportValue,
          options: f.options,
          multiSelect: f.multiSelect,
          radioOptions: f.radioOptions?.map(o => ({ buttonValue: o.buttonValue, label: o.label })),
        })),
        pageContext,
        vaultEntries,
      });

      if (activeMapId.current !== requestId) return;
      if (!result.ok) {
        if (result.cancelled) {
          setStatusMessage("AI mapping stopped.");
        } else {
          setErrorMessage(result.error || "AI form mapping failed.");
        }
        return;
      }

      const resolvedAi: ProposedFill[] = [];
      for (const mapping of result.mappings ?? []) {
        const field = fieldById.get(mapping.fieldId);
        if (!field) continue;
        const proposed = resolveAiMapping(mapping, field, candidatesById, strictMode);
        if (proposed) resolvedAi.push(proposed);
      }

      setProposals(prev => {
        const merged = new Map<string, ProposedFill>();
        for (const item of prev) merged.set(item.fieldId, item);
        for (const aiItem of resolvedAi) {
          const existing = merged.get(aiItem.fieldId);
          // Keep user's explicit manual edits intact.
          if (existing?.source === "manual") continue;
          merged.set(aiItem.fieldId, aiItem);
        }
        return [...merged.values()];
      });

      const protectedCount = resolvedAi.filter(p => p.protectedLocally).length;
      setStatusMessage(
        resolvedAi.length
          ? `AI mapped ${resolvedAi.length} ${resolvedAi.length === 1 ? "field" : "fields"}${protectedCount ? ` (${protectedCount} resolved locally)` : ""}.`
          : "AI didn't find additional matches.",
      );
    } catch (error) {
      if (activeMapId.current === requestId) {
        setErrorMessage(error instanceof Error ? error.message : "AI form mapping failed.");
      }
    } finally {
      if (activeMapId.current === requestId) {
        activeMapId.current = null;
        setMappingBusy(null);
      }
    }
  }

  function stopAiMap() {
    if (!activeMapId.current) return;
    void ai?.cancel(activeMapId.current);
  }

  async function handleApply() {
    if (applying) return;
    setErrorMessage("");
    setApplying(true);
    try {
      const acroResult = applyFormFills(pdf, container, fields, proposals);
      const printedMarkIds = markup ? await applyPrintedFormFills(markup, fields, proposals) : [];
      const totalApplied = acroResult.applied + printedMarkIds.length;
      if (totalApplied === 0) {
        setStatusMessage("No fields selected to apply.");
        return;
      }
      onDirty();
      onUndoSnapshot({
        ...acroResult.snapshot,
        fieldCount: totalApplied,
        printedMarkIds,
      });
      const updatedFields = refreshFieldCurrentValues(pdf, fields);
      onFieldsUpdated(updatedFields);
      if (onAppliedFills && acroResult.applied > 0) {
        const appliedIds = new Set(proposals.filter(p => p.selected).map(p => p.fieldId));
        const appliedValues = new Map<string, string>();
        for (const field of updatedFields) {
          if (field.source !== "printed" && appliedIds.has(field.id)) {
            appliedValues.set(field.id, serializeFieldValue(field.currentValue));
          }
        }
        onAppliedFills(appliedValues);
      }
      if (onAppliedPrintedMarks && printedMarkIds.length > 0) {
        onAppliedPrintedMarks(printedMarkIds);
      }
      setStatusMessage(
        printedMarkIds.length > 0 && acroResult.applied === 0
          ? `Placed ${printedMarkIds.length} editable text ${printedMarkIds.length === 1 ? "box" : "boxes"}. Save a copy to keep changes.`
          : `Applied ${totalApplied} ${totalApplied === 1 ? "field" : "fields"}. Save a copy to keep changes.`,
      );
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Couldn't apply form fills.");
    } finally {
      setApplying(false);
    }
  }

  async function handleUndo() {
    if (!undoSnapshot || applying) return;
    setErrorMessage("");
    setApplying(true);
    try {
      await undoFormFillAll(pdf, container, markup, undoSnapshot);
      onDirty();
      onUndoSnapshot(null);
      onAppliedFills?.(new Map());
      onAppliedPrintedMarks?.([]);
      onFieldsUpdated(refreshFieldCurrentValues(pdf, fields));
      setStatusMessage("Undid last auto-fill.");
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "Couldn't undo last fill.");
    } finally {
      setApplying(false);
    }
  }

  return (
    <aside className="folio-form-panel" aria-label="Fill Form">
      <header className="ai-head">
        <div className="ai-title">
          <Icon name="form" size={16} /> Fill Form
        </div>
        <div className="ai-head-actions">
          <button type="button" className="btn ghost small" onClick={onOpenVault}>Edit Vault</button>
          <button type="button" className="pill-btn" aria-label="Close Fill Form" onClick={onClose}>
            <Icon name="close" size={16} />
          </button>
        </div>
      </header>

      <div className="folio-form-body">
        {vaultLoadError && <p className="form-error" role="alert">{vaultLoadError}</p>}

        {!vaultSnapshot ? (
          <p className="ai-checking">Loading saved information…</p>
        ) : vaultSnapshot.status.locked || !vault ? (
          <div className="ai-card folio-form-card">
            <strong>Vault is locked</strong>
            <p>{vaultStatusText(vaultSnapshot.status)}</p>
            <button type="button" className="btn primary" onClick={onOpenVault}>Unlock Vault</button>
          </div>
        ) : !vault.profiles.length || !vault.entries.length ? (
          <div className="ai-card folio-form-card">
            <strong>No saved information yet</strong>
            <p>Add a profile and a few details to your Vault to auto-fill PDF forms.</p>
            <button type="button" className="btn primary" onClick={onOpenVault}>Open Vault</button>
          </div>
        ) : (
          <>
            <section className="folio-form-section" aria-label="Vault profiles">
              <div className="folio-form-section-head">
                <span>Profiles</span>
                <small>{fillableFields.length} fillable {fillableFields.length === 1 ? "field" : "fields"}</small>
              </div>
              <div className="folio-form-profiles">
                {vault.profiles.map(profile => {
                  const checked = selectedProfileIds.includes(profile.id);
                  return (
                    <label key={profile.id} className={`folio-form-chip ${checked ? "on" : ""}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleProfile(profile.id)}
                      />
                      <span>{profile.name}</span>
                    </label>
                  );
                })}
              </div>
            </section>

            <section className="folio-form-section" aria-label="AI mapping">
              <label className="folio-form-instruction">
                <span>Optional instruction</span>
                <input
                  type="text"
                  value={instruction}
                  disabled={!!mappingBusy}
                  placeholder="e.g. Use business address, leave tax ID blank"
                  onChange={event => setInstruction(event.target.value)}
                />
              </label>
              <div className="folio-form-ai-row">
                {mappingBusy ? (
                  <button type="button" className="btn ghost" onClick={stopAiMap}>
                    <Icon name="stop" size={14} /> Stop
                  </button>
                ) : aiReady ? (
                  <button type="button" className="btn ghost" disabled={!fillableFields.length} onClick={() => void runAiMap()}>
                    <Icon name="sparkle" size={14} /> Map with {providerLabel(provider, geminiMode)}
                  </button>
                ) : ai ? (
                  <button type="button" className="btn ghost" onClick={onOpenAiSettings}>
                    <Icon name="sparkle" size={14} /> Configure AI
                  </button>
                ) : null}
                <span className="folio-form-privacy" title={strictMode
                  ? "Strict privacy mode is on: no vault values leave this device."
                  : "Sensitive IDs and financial entries never leave this device."}>
                  <Icon name="lock" size={12} />
                  {strictMode ? "Strict mode · all local" : "Sensitive values stay local"}
                </span>
              </div>
            </section>

            {printedFieldCount > 0 && (
              <div className="folio-form-printed-note" role="note">
                <strong>Printed form fields</strong>
                <span>Values are placed as editable text boxes on the page.</span>
              </div>
            )}

            {hasAcroFields && (
              <label className="folio-form-mixed-toggle">
                <input
                  type="checkbox"
                  checked={includePrinted}
                  disabled={detectingPrinted}
                  onChange={event => onToggleIncludePrinted(event.target.checked)}
                />
                <span>{detectingPrinted ? "Scanning printed lines…" : "Also detect printed form fields"}</span>
              </label>
            )}

            {errorMessage && <p className="form-error" role="alert">{errorMessage}</p>}
            {statusMessage && <p className="folio-form-status" role="status">{statusMessage}</p>}

            {!fillableFields.length ? (
              <div className="ai-card folio-form-card">
                <p>No fillable interactive form fields were found in this PDF.</p>
              </div>
            ) : groupedProposals.length === 0 ? (
              <div className="ai-card folio-form-card">
                <p>No instant local matches for the selected profiles.{aiReady ? " Try AI mapping for complex or unlabeled fields." : ""}</p>
              </div>
            ) : (
              <div className="folio-form-groups">
                {groupedProposals.map(([pageNum, items]) => (
                  <section key={pageNum} className="folio-form-group" aria-label={`Page ${pageNum}`}>
                    <h4 className="folio-form-page-heading">Page {pageNum}</h4>
                    <ul className="folio-form-list">
                      {items.map(({ field, proposal }) => {
                        const revealed = revealedIds.has(field.id);
                        const masked = Boolean(proposal.sensitive && !revealed && field.kind === "text");
                        return (
                          <li key={field.id} className={`folio-form-item ${proposal.selected ? "" : "muted"}`}>
                            <div className="folio-form-item-head">
                              <input
                                type="checkbox"
                                aria-label={`Include ${field.label}`}
                                checked={proposal.selected}
                                onChange={event => updateProposal(field.id, { selected: event.target.checked })}
                              />
                              <button
                                type="button"
                                className="folio-form-field-link"
                                title={field.nearbyText || field.fieldName}
                                onClick={() => onFocusField(field)}
                              >
                                {field.label}
                              </button>
                            </div>
                            <div className="folio-form-badges">
                              <span className={`folio-badge source-${proposal.source}`}>
                                {proposal.source === "local" ? "Local" : proposal.source === "ai" ? "AI" : "Edited"}
                              </span>
                              <span className={`folio-badge conf-${proposal.confidence}`}>
                                {proposal.confidence}
                              </span>
                              {proposal.protectedLocally && (
                                <span className="folio-badge protected">
                                  <Icon name="lock" size={11} /> Protected locally
                                </span>
                              )}
                              {field.source === "printed" && (
                                <span className="folio-badge printed">Printed</span>
                              )}
                              {hasNonEmptyValue(field) && (
                                <span className="folio-badge existing">Has value</span>
                              )}
                            </div>

                            <div className="folio-form-editor">
                              {field.kind === "text" && (
                                masked ? (
                                  <div className="folio-form-masked">
                                    <code>••••••••</code>
                                    <button type="button" className="link small" onClick={() => toggleReveal(field.id)}>
                                      Reveal
                                    </button>
                                  </div>
                                ) : field.multiLine ? (
                                  <div className="folio-form-input-wrap">
                                    <textarea
                                      aria-label={`Value for ${field.label}`}
                                      rows={2}
                                      maxLength={field.maxLen}
                                      value={typeof proposal.value === "string" ? proposal.value : ""}
                                      onChange={event => updateProposal(field.id, { value: event.target.value, source: "manual" })}
                                    />
                                    {proposal.sensitive && (
                                      <button type="button" className="link small" onClick={() => toggleReveal(field.id)}>
                                        Hide
                                      </button>
                                    )}
                                  </div>
                                ) : (
                                  <div className="folio-form-input-wrap">
                                    <input
                                      type="text"
                                      aria-label={`Value for ${field.label}`}
                                      maxLength={field.maxLen}
                                      value={typeof proposal.value === "string" ? proposal.value : ""}
                                      onChange={event => updateProposal(field.id, { value: event.target.value, source: "manual" })}
                                    />
                                    {proposal.sensitive && (
                                      <button type="button" className="link small" onClick={() => toggleReveal(field.id)}>
                                        Hide
                                      </button>
                                    )}
                                  </div>
                                )
                              )}

                              {field.kind === "checkbox" && (
                                <label className="folio-form-bool">
                                  <input
                                    type="checkbox"
                                    aria-label={`Value for ${field.label}`}
                                    checked={Boolean(proposal.value)}
                                    onChange={event => updateProposal(field.id, { value: event.target.checked, source: "manual" })}
                                  />
                                  <span>{proposal.value ? "Checked" : "Unchecked"}</span>
                                </label>
                              )}

                              {field.kind === "radio" && field.radioOptions && (
                                <select
                                  aria-label={`Value for ${field.label}`}
                                  value={typeof proposal.value === "string" ? proposal.value : ""}
                                  onChange={event => updateProposal(field.id, { value: event.target.value, source: "manual" })}
                                >
                                  {field.radioOptions.map(opt => (
                                    <option key={opt.widgetId} value={opt.buttonValue}>
                                      {opt.label || opt.buttonValue}
                                    </option>
                                  ))}
                                </select>
                              )}

                              {field.kind === "choice" && field.options && (
                                field.multiSelect ? (
                                  <select
                                    multiple
                                    aria-label={`Value for ${field.label}`}
                                    value={Array.isArray(proposal.value) ? proposal.value : proposal.value ? [String(proposal.value)] : []}
                                    onChange={event => {
                                      const values = Array.from(event.target.selectedOptions).map(o => o.value);
                                      updateProposal(field.id, { value: values, source: "manual" });
                                    }}
                                  >
                                    {field.options.map(opt => (
                                      <option key={opt.exportValue} value={opt.exportValue}>
                                        {opt.displayValue}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <select
                                    aria-label={`Value for ${field.label}`}
                                    value={typeof proposal.value === "string" ? proposal.value : ""}
                                    onChange={event => updateProposal(field.id, { value: event.target.value, source: "manual" })}
                                  >
                                    {field.options.map(opt => (
                                      <option key={opt.exportValue} value={opt.exportValue}>
                                        {opt.displayValue}
                                      </option>
                                    ))}
                                  </select>
                                )
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            )}

            {signatureFields.length > 0 && (
              <section className="folio-form-section" aria-label="Signature fields">
                <div className="folio-form-section-head">
                  <span>Signatures</span>
                  <small>{signatureFields.length}</small>
                </div>
                <ul className="folio-form-signatures">
                  {signatureFields.map(sig => (
                    <li key={sig.id}>
                      <button type="button" className="folio-form-field-link" onClick={() => onFocusField(sig)}>
                        {sig.label} (p. {sig.page})
                      </button>
                      <button type="button" className="btn ghost small" onClick={() => onSignField(sig)}>
                        Sign…
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {unmatchedFields.length > 0 && (
              <details className="folio-form-unmatched">
                <summary>Unmatched fields ({unmatchedFields.length})</summary>
                <ul>
                  {unmatchedFields.map(field => (
                    <li key={field.id}>
                      <button type="button" className="folio-form-field-link" onClick={() => onFocusField(field)}>
                        {field.label} <small>(p. {field.page})</small>
                      </button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </>
        )}
      </div>

      <footer className="folio-form-footer">
        <button
          type="button"
          className="btn primary"
          disabled={selectedCount === 0 || !!mappingBusy || applying}
          onClick={() => void handleApply()}
        >
          {applying ? "Applying…" : `Apply selected (${selectedCount})`}
        </button>
        {undoSnapshot && (
          <button type="button" className="btn ghost" disabled={!!mappingBusy || applying} onClick={() => void handleUndo()}>
            <Icon name="undo" size={14} /> Undo last fill
          </button>
        )}
      </footer>
    </aside>
  );
}
