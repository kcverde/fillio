import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { savedGeminiMode, savedProvider, subscribeAiPreferences } from "../ai";
import { Icon } from "../icons";
import { readSetting } from "../preferences";
import { addProfile, vaultStatusText, vaultStore } from "../vault/store";
import type { VaultCategory, VaultData, VaultSnapshot } from "../vault/types";
import { vaultError } from "../vault/useVault";
import { applyCaptureSelections, type CaptureAction, type CaptureCandidate } from "./manualCapture";

const CATEGORIES: { id: VaultCategory; name: string }[] = [
  { id: "identity", name: "Identity" },
  { id: "contact", name: "Contact" },
  { id: "address", name: "Address" },
  { id: "work", name: "Work" },
  { id: "ids", name: "IDs" },
  { id: "financial", name: "Financial" },
  { id: "medical", name: "Medical" },
  { id: "dates", name: "Dates" },
  { id: "notes", name: "Notes" },
  { id: "custom", name: "Custom" },
];

interface Props {
  docName: string;
  vaultSnapshot: VaultSnapshot | null;
  targetProfileId: string | null;
  onTargetProfileChange: (profileId: string) => void;
  candidates: CaptureCandidate[];
  afterSave: boolean;
  onSaved: (capturedIds: string[], count: number) => void;
  onDismissAll: (ids: string[]) => void;
  onOpenVault: () => void;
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

export function CaptureBar({
  docName,
  vaultSnapshot,
  targetProfileId,
  onTargetProfileChange,
  candidates,
  afterSave,
  onSaved,
  onDismissAll,
  onOpenVault,
}: Props) {
  const ai = window.folioDesktop?.ai;
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState<CaptureCandidate[]>([]);
  const [revealed, setRevealed] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [error, setError] = useState("");
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);
  const cleanId = useRef<string | null>(null);

  const provider = useSyncExternalStore(subscribeAiPreferences, savedProvider);
  const geminiMode = useSyncExternalStore(subscribeAiPreferences, savedGeminiMode);
  const askProvider = provider === "gemini" && geminiMode === "agy" ? "agy" : provider;
  const savedModel = useSyncExternalStore(subscribeAiPreferences, () => readSetting(`folio:ai-model:${askProvider}`) ?? "");
  const keyRevision = useSyncExternalStore(subscribeAiPreferences, () => readSetting("folio:ai-key-revision"));

  useEffect(() => {
    if (!open || !ai) return;
    let current = true;
    void ai.status().then(next => { if (current) setAiStatus(next); }).catch(() => {});
    return () => { current = false; };
  }, [open, ai, keyRevision, provider, geminiMode]);

  useEffect(() => () => {
    if (cleanId.current) void ai?.cancel(cleanId.current);
  }, [ai]);

  // Merge fresh candidates into popover drafts while preserving user edits to label/action/sensitive.
  useEffect(() => {
    setDrafts(prev => {
      const prevById = new Map(prev.map(item => [item.id, item]));
      return candidates.map(candidate => {
        const existing = prevById.get(candidate.id);
        if (existing && existing.value === candidate.value && existing.mode === candidate.mode) {
          return { ...candidate, label: existing.label, category: existing.category, action: existing.action, sensitive: existing.sensitive };
        }
        return candidate;
      });
    });
  }, [candidates]);

  // Close popover automatically if all candidates vanish.
  useEffect(() => {
    if (!candidates.length && open) setOpen(false);
  }, [candidates.length, open]);

  const vault: VaultData | null = vaultSnapshot?.data ?? null;
  const activeCount = useMemo(() => drafts.filter(d => d.action !== "skip").length, [drafts]);
  const hasCryptic = useMemo(() => drafts.some(d => d.crypticLabel && d.action !== "skip"), [drafts]);
  const aiReady = Boolean(ai && isProviderReady(askProvider, aiStatus));

  if (!candidates.length) return null;

  const updateDraft = (id: string, patch: Partial<CaptureCandidate>) => {
    setDrafts(prev => prev.map(item => (item.id === id ? { ...item, ...patch } : item)));
  };

  const toggleReveal = (id: string) => {
    setRevealed(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  async function handleCleanLabels() {
    if (!ai || cleaning) return;
    const targets = drafts.filter(d => d.action !== "skip");
    if (!targets.length) return;
    setError("");
    const id = crypto.randomUUID();
    cleanId.current = id;
    setCleaning(true);
    try {
      let model = savedModel;
      if (!model && askProvider === "chatgpt") {
        const res = await ai.chatgptModels();
        if (res.ok && res.models?.length) model = res.models[0].id;
      }
      if (!model && askProvider !== "claude" && askProvider !== "agy") {
        throw new Error("Choose an AI model in Settings before cleaning labels.");
      }
      // Privacy: only field metadata is sent — never any user-entered values.
      const result = await ai.cleanLabels({
        id,
        provider: askProvider,
        model,
        documentName: docName,
        fields: targets.map(d => ({
          fieldId: d.id,
          fieldName: d.observation.fieldName,
          label: d.label,
          nearbyText: d.observation.nearbyText,
          sectionHeading: d.observation.sectionHeading,
        })),
      });
      if (cleanId.current !== id) return;
      if (!result.ok) {
        if (!result.cancelled) setError(result.error || "Couldn't clean up labels.");
        return;
      }
      const byId = new Map((result.labels ?? []).map(l => [l.fieldId, l]));
      setDrafts(prev => prev.map(item => {
        const cleaned = byId.get(item.id);
        if (!cleaned) return item;
        return {
          ...item,
          label: cleaned.label,
          category: cleaned.category,
          key: cleaned.key || item.key,
          sensitive: item.sensitive || cleaned.sensitive,
          crypticLabel: false,
        };
      }));
    } catch (cause) {
      if (cleanId.current === id) setError(cause instanceof Error ? cause.message : "Couldn't clean up labels.");
    } finally {
      if (cleanId.current === id) {
        cleanId.current = null;
        setCleaning(false);
      }
    }
  }

  async function handleSave() {
    if (!vaultSnapshot || !vault || saving || activeCount === 0) return;
    setSaving(true);
    setError("");
    try {
      let workingVault = vault;
      let profileId = targetProfileId;
      if (!profileId || !workingVault.profiles.some(p => p.id === profileId)) {
        if (workingVault.profiles.length) {
          profileId = (workingVault.profiles.find(p => p.isDefault) ?? workingVault.profiles[0]).id;
        } else {
          workingVault = addProfile(workingVault, "Personal", "personal");
          profileId = workingVault.profiles[0].id;
        }
      }
      const { nextVault, savedCount } = applyCaptureSelections(workingVault, profileId, drafts);
      if (savedCount === 0) {
        setOpen(false);
        return;
      }
      await vaultStore().save(nextVault, vaultSnapshot.status.revision);
      const handledIds = drafts.map(d => d.id);
      setOpen(false);
      onSaved(handledIds, savedCount);
    } catch (cause) {
      setError(vaultError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="folio-capture-anchor">
      {open && (
        <section
          className="folio-capture-popover"
          role="dialog"
          aria-label="Save form details to Vault"
          onKeyDown={event => {
            if (event.key === "Escape") { event.stopPropagation(); setOpen(false); }
          }}
        >
          <header className="folio-capture-head">
            <strong>Save to Vault</strong>
            <button type="button" className="pill-btn" aria-label="Close save popover" onClick={() => setOpen(false)}>
              <Icon name="close" size={14} />
            </button>
          </header>

          {!vaultSnapshot ? (
            <p className="folio-form-status">Loading Vault…</p>
          ) : vaultSnapshot.status.locked || !vault ? (
            <div className="folio-form-card">
              <p>{vaultStatusText(vaultSnapshot.status)}</p>
              <button type="button" className="btn primary" onClick={onOpenVault}>Unlock Vault</button>
            </div>
          ) : (
            <>
              <div className="folio-capture-controls">
                <label className="folio-capture-profile">
                  <span>Profile</span>
                  <select
                    aria-label="Target profile"
                    value={targetProfileId ?? ""}
                    onChange={event => onTargetProfileChange(event.target.value)}
                  >
                    {vault.profiles.length ? (
                      vault.profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)
                    ) : (
                      <option value="">Personal (new profile)</option>
                    )}
                  </select>
                </label>
                {aiReady && hasCryptic && (
                  <button
                    type="button"
                    className="btn ghost small"
                    disabled={cleaning || saving}
                    onClick={() => void handleCleanLabels()}
                  >
                    <Icon name="sparkle" size={13} /> {cleaning ? "Cleaning…" : "Clean up labels with AI"}
                  </button>
                )}
              </div>

              <ul className="folio-capture-list">
                {drafts.map(draft => {
                  const isRevealed = revealed.has(draft.id);
                  const masked = draft.sensitive && !isRevealed;
                  const skipped = draft.action === "skip";
                  return (
                    <li key={draft.id} className={`folio-capture-row ${skipped ? "muted" : ""}`}>
                      <div className="folio-capture-row-top">
                        <input
                          type="text"
                          className="folio-capture-label-input"
                          aria-label={`Label for ${draft.observation.label || draft.label}`}
                          value={draft.label}
                          disabled={skipped}
                          onChange={event => updateDraft(draft.id, { label: event.target.value })}
                        />
                        <select
                          aria-label={`Action for ${draft.label}`}
                          value={draft.action}
                          onChange={event => updateDraft(draft.id, { action: event.target.value as CaptureAction })}
                        >
                          {draft.mode === "update" ? (
                            <>
                              <option value="update">Update existing</option>
                              <option value="add">Save as new</option>
                              <option value="skip">Skip</option>
                            </>
                          ) : (
                            <>
                              <option value="add">Add</option>
                              <option value="skip">Skip</option>
                            </>
                          )}
                        </select>
                      </div>

                      <div className="folio-capture-value-line">
                        {masked ? (
                          <>
                            <code>••••••••</code>
                            <button type="button" className="link small" onClick={() => toggleReveal(draft.id)}>Reveal</button>
                          </>
                        ) : (
                          <>
                            <span className="folio-capture-val">{draft.value}</span>
                            {draft.sensitive && (
                              <button type="button" className="link small" onClick={() => toggleReveal(draft.id)}>Hide</button>
                            )}
                          </>
                        )}
                      </div>

                      {draft.mode === "update" && draft.action === "update" && draft.existingValue && !draft.sensitive && (
                        <small className="folio-capture-diff">Replaces: {draft.existingValue}</small>
                      )}

                      <div className="folio-capture-meta">
                        <select
                          aria-label={`Category for ${draft.label}`}
                          value={draft.category}
                          disabled={skipped || (draft.mode === "update" && draft.action === "update")}
                          onChange={event => updateDraft(draft.id, { category: event.target.value as VaultCategory })}
                        >
                          {CATEGORIES.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                        </select>
                        <label className="folio-capture-sensitive">
                          <input
                            type="checkbox"
                            aria-label={`Mark ${draft.label} as sensitive`}
                            checked={draft.sensitive}
                            disabled={skipped}
                            onChange={event => updateDraft(draft.id, { sensitive: event.target.checked })}
                          />
                          <span>Sensitive</span>
                        </label>
                      </div>
                    </li>
                  );
                })}
              </ul>

              {error && <p className="form-error" role="alert">{error}</p>}

              <footer className="folio-capture-footer">
                <button type="button" className="btn ghost" disabled={saving} onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={saving || activeCount === 0}
                  onClick={() => void handleSave()}
                >
                  {saving ? "Saving…" : `Save ${activeCount} to Vault`}
                </button>
              </footer>
            </>
          )}
        </section>
      )}

      <section className="folio-capture-pill" aria-label="Save entered form details">
        <Icon name="vault" size={15} />
        <span>
          {afterSave
            ? `Copy saved · ${candidates.length} new ${candidates.length === 1 ? "detail" : "details"}`
            : `${candidates.length} new ${candidates.length === 1 ? "detail" : "details"} entered`}
        </span>
        <button type="button" className="btn primary" onClick={() => setOpen(v => !v)}>
          Save to Vault
        </button>
        <button
          type="button"
          className="pill-btn"
          aria-label="Dismiss capture suggestion"
          onClick={() => { setOpen(false); onDismissAll(candidates.map(c => c.id)); }}
        >
          <Icon name="close" size={14} />
        </button>
      </section>
    </div>
  );
}
