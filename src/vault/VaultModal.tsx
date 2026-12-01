import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { isEncryptedBackup, MAX_ALIASES, MAX_ALIAS_LENGTH, MAX_VAULT_FILE, VAULT_CONFLICT } from "../../electron/vault-format.mjs";
import { Modal } from "../Dialogs";
import { copyText } from "../clipboard";
import { addProfile, displayValue, matchesEntry, putEntry, removeEntry, removeProfile, renameProfile,
  sensitiveByDefault, vaultKey, vaultStatusText, vaultStore } from "./store";
import { categoryLabels, profileKinds, templates } from "./templates";
import type { VaultBridge, VaultCategory, VaultEntry, VaultProfileKind } from "./types";
import { useVault, vaultError } from "./useVault";

export type VaultAction = "manage" | "export" | "import";
type Editor =
  | { kind: "profile"; id?: string }
  | { kind: "entry"; entry: VaultEntry }
  | { kind: "delete-profile" | "delete-entry"; id: string; label: string }
  | { kind: "passphrase" | "import" | "export" };

const readVault = (store: VaultBridge) => store.load();

export function VaultModal({ initialAction = "manage", onClose, onDownload }: {
  initialAction?: VaultAction; onClose: () => void; onDownload: (blob: Blob, name: string) => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const { value, error: loadError } = useVault(readVault, refresh);
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<VaultCategory | "">("");
  const [editor, setEditor] = useState<{ form: Editor; revision: string } | null>(null);
  const [requested, setRequested] = useState(initialAction);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const actions = useRef<HTMLDivElement>(null);

  const data = value?.data;
  const status = value?.status;
  const revision = status?.revision ?? "";
  const profile = data?.profiles.find(item => item.id === selected)
    ?? data?.profiles.find(item => item.isDefault);
  const entries = data?.entries.filter(entry => entry.profileId === profile?.id) ?? [];
  const quickFields = profile ? templates[profile.kind].filter(field => !entries.some(entry => entry.key === field.key)) : [];
  const visibleEntries = entries.filter(entry => (!filter || entry.category === filter) && matchesEntry(entry, query));
  const form = editor?.form;
  useEffect(() => {
    if (!data || editor || requested === "manage") return;
    setEditor({ form: { kind: requested }, revision });
    setRequested("manage");
  }, [data, editor, requested, revision]);
  const expected = editor?.revision ?? revision;
  const stale = expected !== revision;
  const store = vaultStore();

  function open(form: Editor) {
    if (form.kind !== "passphrase") setRequested("manage");
    setEditor({ form, revision });
    setError("");
    setNotice("");
  }

  function cancel() {
    setRequested("manage");
    setEditor(null);
    setError("");
    requestAnimationFrame(() => actions.current?.querySelector("button")?.focus());
  }

  async function run(action: () => Promise<void>, message = "", preserveShortcut = false) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      if (preserveShortcut) setEditor(null);
      else cancel();
      setNotice(message);
    }
    catch (cause) { setError(vaultError(cause)); }
    finally { running.current = false; setBusy(false); }
  }

  function addEntry(field?: { key: string; label: string; category: VaultCategory; aliases: string[] }) {
    if (!profile) return;
    open({ kind: "entry", entry: {
      id: crypto.randomUUID(), profileId: profile.id, key: field?.key ?? "", label: field?.label ?? "",
      category: field?.category ?? "custom", aliases: field?.aliases ?? [], value: "",
      sensitive: sensitiveByDefault(field?.category ?? "custom"), source: "manual", updatedAt: Date.now(),
    } });
  }

  const submitProfile = (name: string, kind: VaultProfileKind, id?: string) => {
    if (!data) return;
    void run(async () => {
      const next = id ? renameProfile(data, id, name) : addProfile(data, name, kind);
      await store.save(next, expected);
      setSelected(id ?? next.profiles[next.profiles.length - 1].id);
      setFilter("");
      setQuery("");
    }, "Profile saved.");
  };

  function renderEditor() {
    if (!form) return null;
    if (stale) return <button className="btn ghost" onClick={cancel}>Discard draft</button>;
    if (form.kind === "export" && data) return <ExportForm disabled={busy} onCancel={cancel} onExport={passphrase =>
      void run(async () => {
        const text = await store.export(expected, passphrase);
        onDownload(new Blob([text], { type: "application/json" }), passphrase ? "fillio-vault.encrypted.json" : "fillio-vault.json");
      }, "Backup exported.")} />;
    if (form.kind === "import" && data) return <ImportForm disabled={busy} onCancel={cancel}
      onImport={(text, passphrase) => void run(() => store.import(text, expected, passphrase), "Backup imported.")} />;
    if (form.kind === "passphrase" && status && !status.exists) return <PassphraseForm setup disabled={busy} onCancel={cancel}
      onSubmit={passphrase => void run(() => store.unlock(passphrase, expected), "Passphrase set.", true)} />;
    if (!data) return null;
    if (form.kind === "profile") {
      const editing = data.profiles.find(item => item.id === form.id);
      return <ProfileForm name={editing?.name ?? ""} kind={editing?.kind ?? "personal"} rename={!!form.id}
        disabled={busy} onCancel={cancel} onSubmit={(name, kind) => submitProfile(name, kind, form.id)} />;
    }
    if (form.kind === "entry") return <EntryForm entry={form.entry} disabled={busy} onCancel={cancel}
      onSubmit={entry => void run(() => store.save(putEntry(data, entry), expected), "Entry saved.")} />;
    if (form.kind === "delete-profile" || form.kind === "delete-entry") {
      const isProfile = form.kind === "delete-profile";
      return <VaultForm title={isProfile ? "Delete profile" : "Delete entry"} disabled={busy} onCancel={cancel}
        submit="Delete" onSubmit={() => void run(() => store.save(
          isProfile ? removeProfile(data, form.id) : removeEntry(data, form.id), expected), "Deleted.")}>
        <p>Delete <strong>{form.label}</strong>{isProfile ? " and all its entries" : ""}?</p>
      </VaultForm>;
    }
  }

  return <Modal title="My Info / Vault" onClose={onClose} trapFocus>
    <div className="vault">
      <p className="vault-hint" aria-live="polite">{status ? vaultStatusText(status) : !loadError && "Loading saved information…"}</p>
      {status?.backend === "passphrase" && status.locked && <PassphraseForm disabled={busy} onSubmit={passphrase =>
        void run(() => store.unlock(passphrase, revision), "Vault unlocked.", true)} />}
      {status?.backend === "unavailable" && !form && <button className="btn primary" onClick={() => open({ kind: "passphrase" })}>Set vault passphrase</button>}
      {status?.backend === "os" && status.locked && <button className="btn ghost" onClick={() => setRefresh(count => count + 1)}>Try again</button>}
      {error || loadError || stale ? <p className="form-error" role="alert">{error || loadError || VAULT_CONFLICT}</p> : null}
      <div role="status" className="vault-hint">{notice}</div>

      {form ? renderEditor() : data && status && <>
        <div className="vault-actions" ref={actions}>
          <button className="btn ghost" onClick={() => open({ kind: "import" })}>Import</button>
          <button className="btn ghost" disabled={!status.exists} onClick={() => open({ kind: "export" })}>Export</button>
          {status.backend === "passphrase" && <button className="btn ghost" disabled={busy}
            onClick={() => void run(() => store.unlock(null, revision), "Vault locked.")}>Lock vault</button>}
          {status.backend === "os" && !status.exists && <button className="btn ghost"
            onClick={() => open({ kind: "passphrase" })}>Use a passphrase</button>}
        </div>
        <div className="vault-actions vault-profiles">
          {profile && <label>Profile
            <select value={profile.id} onChange={event => { setSelected(event.target.value); setQuery(""); setFilter(""); setNotice(""); }}>
              {data.profiles.map(item => <option key={item.id} value={item.id}>{item.name} ({profileKinds[item.kind]})</option>)}
            </select>
          </label>}
          <button className={profile ? "btn ghost" : "btn primary"} onClick={() => open({ kind: "profile" })}>Add profile</button>
          {profile && <>
            <button className="btn ghost" onClick={() => open({ kind: "profile", id: profile.id })}>Rename</button>
            <button className="btn ghost" onClick={() => open({ kind: "delete-profile", id: profile.id, label: profile.name })}>Delete profile</button>
          </>}
        </div>
        {!profile && <p className="vault-hint">Add a profile to start saving information.</p>}
        {profile && <>
          <div className="vault-actions">
            <button className="btn primary" onClick={() => addEntry()}>Add entry</button>
            <button className="btn ghost" onClick={() => addEntry({ key: "", label: "", category: "notes", aliases: [] })}>Add note</button>
            {!!quickFields.length && <label>Quick add
              <select value="" onChange={event => {
                const field = quickFields.find(item => item.key === event.target.value);
                if (field) addEntry(field);
              }}>
                <option value="">Choose a field</option>
                {quickFields.map(field => <option key={field.key} value={field.key}>{field.label}</option>)}
              </select>
            </label>}
          </div>
          {!!entries.length && <div className="vault-actions">
            <label>Search entries<input type="search" spellCheck={false} value={query} onChange={event => setQuery(event.target.value)} /></label>
            <label>Category<select value={filter} onChange={event => setFilter(event.target.value as typeof filter)}>
              <option value="">All categories</option><CategoryOptions />
            </select></label>
          </div>}
          {!visibleEntries.length && <p className="vault-hint">{entries.length ? "No matching entries." : "This profile has no entries yet."}</p>}
          <ul className="vault-entries" key={revision + profile.id}>
            {visibleEntries.map(entry => <EntryRow key={entry.id} entry={entry} onEdit={() => open({ kind: "entry", entry })}
              onDelete={() => open({ kind: "delete-entry", id: entry.id, label: entry.label })}
              onCopy={async () => {
                setNotice("");
                setError("");
                if (await copyText(entry.value)) setNotice("Copied to clipboard.");
                else setError("Couldn't copy this entry.");
              }} />)}
          </ul>
        </>}
      </>}
    </div>
  </Modal>;
}

function EntryRow({ entry, onEdit, onDelete, onCopy }: { entry: VaultEntry; onEdit: () => void; onDelete: () => void; onCopy: () => void }) {
  const [revealed, setRevealed] = useState(false);
  return <li>
    <div className="vault-entry-value">
      <strong>{entry.label}</strong><small>{categoryLabels[entry.category]}</small>
      <span>
        {entry.sensitive && !revealed ? <>
          <span aria-hidden="true">{displayValue(entry, false)}</span>
          <span className="vault-screen-reader">Sensitive value hidden</span>
        </> : displayValue(entry, revealed)}
      </span>
    </div>
    <div className="vault-actions">
      {entry.sensitive && <button className="btn ghost" aria-label={`${revealed ? "Hide" : "Reveal"} ${entry.label}`}
        onClick={() => setRevealed(!revealed)}>{revealed ? "Hide" : "Reveal"}</button>}
      <button className="btn ghost" aria-label={`Copy ${entry.label}`} onClick={onCopy}>Copy</button>
      <button className="btn ghost" aria-label={`Edit ${entry.label}`} onClick={onEdit}>Edit</button>
      <button className="btn ghost" aria-label={`Delete ${entry.label}`} onClick={onDelete}>Delete</button>
    </div>
  </li>;
}

type FormProps = { disabled: boolean; onCancel?: () => void };
function VaultForm({ title, submit, onSubmit, disabled, onCancel, children }: FormProps & {
  title: string; submit: string; onSubmit: () => void; children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [title]);
  function handleSubmit(event: FormEvent) { event.preventDefault(); if (!disabled) onSubmit(); }
  return <form className="vault-form" autoComplete="off" spellCheck={false} onSubmit={handleSubmit}>
    <h3 tabIndex={-1} ref={heading}>{title}</h3>
    {children}
    <div className="vault-actions">
      {onCancel && <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>}
      <button className="btn primary" type="submit" disabled={disabled}>{submit}</button>
    </div>
  </form>;
}

function ProfileForm({ name, kind, rename, onSubmit, ...props }: FormProps & {
  name: string; kind: VaultProfileKind; rename: boolean; onSubmit: (name: string, kind: VaultProfileKind) => void;
}) {
  const [label, setLabel] = useState(name);
  const [type, setType] = useState(kind);
  return <VaultForm {...props} title={rename ? "Rename profile" : "Add profile"} submit="Save profile"
    disabled={props.disabled || !label.trim()} onSubmit={() => onSubmit(label, type)}>
    <label>Profile name<input required maxLength={120} value={label} onChange={event => setLabel(event.target.value)} /></label>
    {!rename && <label>Profile type<select value={type} onChange={event => setType(event.target.value as VaultProfileKind)}>
      {Object.entries(profileKinds).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select></label>}
  </VaultForm>;
}

function CategoryOptions() {
  return <>{Object.entries(categoryLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</>;
}

function EntryForm({ entry, onSubmit, ...props }: FormProps & { entry: VaultEntry; onSubmit: (entry: VaultEntry) => void }) {
  const [label, setLabel] = useState(entry.label);
  const [value, setValue] = useState(entry.value);
  const [category, setCategory] = useState(entry.category);
  const [aliases, setAliases] = useState(entry.aliases.join(", "));
  const [sensitive, setSensitive] = useState(entry.sensitive);
  const [revealed, setRevealed] = useState(false);
  const fieldKey = entry.key || vaultKey(label);
  const aliasList = aliases.split(",").map(alias => alias.trim()).filter(Boolean);
  const invalidAliases = aliasList.length > MAX_ALIASES || aliasList.some(alias => alias.length > MAX_ALIAS_LENGTH);
  const maskedMultiline = sensitive && !revealed && (category === "notes" || /[\r\n]/.test(value));
  return <VaultForm {...props} title={entry.value ? "Edit entry" : "Add entry"} submit="Save entry"
    disabled={props.disabled || !fieldKey || !label.trim() || !value.trim() || invalidAliases}
    onSubmit={() => onSubmit({ ...entry, label: label.trim(), key: fieldKey, value, category, sensitive,
      aliases: aliasList, updatedAt: Date.now() })}>
    <label>Label<input required maxLength={120} value={label} onChange={event => setLabel(event.target.value)}
      aria-describedby={label.trim() && !fieldKey ? "vault-label-hint" : undefined} /></label>
    {label.trim() && !fieldKey && <p className="vault-hint" id="vault-label-hint">Include a letter or number in the label.</p>}
    <label>Category<select value={category} onChange={event => {
      const next = event.target.value as VaultCategory;
      setCategory(next);
      if (sensitiveByDefault(next)) { setSensitive(true); setRevealed(false); }
    }}><CategoryOptions /></select></label>
    <label className="vault-check"><input type="checkbox" checked={sensitive} onChange={event => {
      setSensitive(event.target.checked); setRevealed(false);
    }} /> Mask sensitive value</label>
    <div className="vault-value-field">
      <label htmlFor="vault-entry-value">Value</label>
      {maskedMultiline ? <input id="vault-entry-value" type="text" readOnly value={value ? "••••••••" : ""} placeholder="Reveal value to edit"
        aria-describedby="vault-multiline-hint" />
        : sensitive && !revealed ? <input id="vault-entry-value" required type="password" autoComplete="off" maxLength={16000}
          value={value} onChange={event => setValue(event.target.value)} />
          : <textarea id="vault-entry-value" required maxLength={16000} rows={category === "notes" ? 5 : 2}
            value={value} onChange={event => setValue(event.target.value)} />}
    </div>
    {maskedMultiline && <p className="vault-hint" id="vault-multiline-hint">Reveal the value to edit it.</p>}
    {sensitive && <button type="button" className="btn ghost" onClick={() => setRevealed(!revealed)}>{revealed ? "Hide value" : "Reveal value"}</button>}
    <label>Aliases<input value={aliases} placeholder="Separate aliases with commas"
      aria-describedby={invalidAliases ? "vault-alias-hint" : undefined} onChange={event => setAliases(event.target.value)} /></label>
    {invalidAliases && <p className="vault-hint" id="vault-alias-hint">Use up to {MAX_ALIASES} aliases of {MAX_ALIAS_LENGTH} characters each.</p>}
  </VaultForm>;
}

function PassphraseForm({ setup, onSubmit, ...props }: FormProps & { setup?: boolean; onSubmit: (passphrase: string) => void }) {
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  return <VaultForm {...props} title={setup ? "Set vault passphrase" : "Unlock saved information"} submit={setup ? "Set passphrase" : "Unlock"}
    disabled={props.disabled || !passphrase || (!!setup && (passphrase.trim().length < 12 || confirm !== passphrase))}
    onSubmit={() => onSubmit(passphrase)}>
    {setup
      ? <p className="vault-hint">Use at least 12 characters. You’ll need this passphrase each time Fillio starts. Fillio cannot recover it for you.</p>
      : <p className="vault-hint">Forgot the passphrase? To start over, clear saved info in Settings → Storage.</p>}
    <label>Vault passphrase<input type="password" required maxLength={1024} autoComplete="off"
      value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>
    {setup && <label>Confirm passphrase<input type="password" required maxLength={1024} autoComplete="off"
      value={confirm} onChange={event => setConfirm(event.target.value)} /></label>}
  </VaultForm>;
}

function ExportForm({ onExport, ...props }: FormProps & { onExport: (passphrase?: string) => void }) {
  const [encrypted, setEncrypted] = useState(true);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  return <VaultForm {...props} title="Export saved information" submit="Download backup"
    disabled={props.disabled || (encrypted && (passphrase.trim().length < 12 || confirm !== passphrase))}
    onSubmit={() => onExport(encrypted ? passphrase : undefined)}>
    <label>Backup format<select value={encrypted ? "encrypted" : "json"} onChange={event => setEncrypted(event.target.value === "encrypted")}>
      <option value="encrypted">Passphrase-encrypted</option><option value="json">Unencrypted JSON</option>
    </select></label>
    {encrypted ? <>
      <label>Backup passphrase<input type="password" minLength={12} maxLength={1024} autoComplete="off"
        value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>
      <label>Confirm backup passphrase<input type="password" maxLength={1024} autoComplete="off"
        value={confirm} onChange={event => setConfirm(event.target.value)} /></label>
      <p className="vault-hint">Use at least 12 characters. Keep this passphrase to restore the backup.</p>
    </> : <p className="vault-hint">Anyone with this file can read every entry, including sensitive values.</p>}
  </VaultForm>;
}

function ImportForm({ onImport, ...props }: FormProps & { onImport: (text: string, passphrase?: string) => void }) {
  const [backup, setBackup] = useState<{ text: string; encrypted: boolean } | null>(null);
  const [passphrase, setPassphrase] = useState("");
  const [error, setError] = useState("");
  const selection = useRef(0);
  return <VaultForm {...props} title="Import saved information" submit="Replace saved information"
    disabled={props.disabled || !backup || (backup.encrypted && !passphrase)} onSubmit={() => {
      if (backup) onImport(backup.text, backup.encrypted ? passphrase : undefined);
    }}>
    <p className="vault-hint">Importing replaces all current profiles and entries.</p>
    <label>Vault backup file<input type="file" accept=".json,application/json" onChange={async event => {
      const current = ++selection.current;
      const file = event.target.files?.[0];
      setBackup(null);
      setPassphrase("");
      setError("");
      if (!file) return;
      try {
        if (file.size > MAX_VAULT_FILE) throw new Error("This vault file is too large.");
        const text = await file.text();
        if (current === selection.current) setBackup({ text, encrypted: isEncryptedBackup(text) });
      } catch (cause) { if (current === selection.current) setError(vaultError(cause)); }
    }} /></label>
    {backup?.encrypted && <label>Backup passphrase<input type="password" autoComplete="off" maxLength={1024}
      value={passphrase} onChange={event => setPassphrase(event.target.value)} /></label>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </VaultForm>;
}
