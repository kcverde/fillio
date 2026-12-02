import { emptyVault, exportVault, importVault, serializeVault, VAULT_CONFLICT } from "../../electron/vault-format.mjs";
import { openFolioDatabase, tx, VAULT } from "../recent";
import type { VaultBridge, VaultData, VaultEntry, VaultProfileKind, VaultSnapshot, VaultStatus } from "./types";

export function addProfile(data: VaultData, name: string, kind: VaultProfileKind): VaultData {
  const now = Date.now();
  return { ...data, profiles: [...data.profiles, {
    id: crypto.randomUUID(), name: name.trim(), kind, isDefault: !data.profiles.length, createdAt: now, updatedAt: now,
  }] };
}

export function renameProfile(data: VaultData, id: string, name: string): VaultData {
  return { ...data, profiles: data.profiles.map(profile =>
    profile.id === id ? { ...profile, name: name.trim(), updatedAt: Date.now() } : profile) };
}

export function removeProfile(data: VaultData, id: string): VaultData {
  const profiles = data.profiles.filter(profile => profile.id !== id);
  if (profiles.length && !profiles.some(profile => profile.isDefault)) {
    profiles[0] = { ...profiles[0], isDefault: true, updatedAt: Date.now() };
  }
  return { ...data, profiles, entries: data.entries.filter(entry => entry.profileId !== id) };
}

export function putEntry(data: VaultData, entry: VaultEntry): VaultData {
  const entries = [...data.entries];
  const index = entries.findIndex(item => item.id === entry.id);
  if (index >= 0) entries[index] = entry;
  else entries.push(entry);
  return { ...data, entries };
}

export function removeEntry(data: VaultData, id: string): VaultData {
  return { ...data, entries: data.entries.filter(entry => entry.id !== id) };
}

export const vaultKey = (label: string) => label.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_|_$/g, "");
export const sensitiveByDefault = (category: VaultEntry["category"]) => category === "ids" || category === "financial";

export function matchesEntry(entry: VaultEntry, query: string) {
  const needle = query.trim().toLowerCase();
  return !needle || [entry.label, entry.key.replaceAll("_", " "), ...entry.aliases, ...(!entry.sensitive ? [entry.value] : [])]
    .some(field => field.toLowerCase().includes(needle));
}

export function displayValue(entry: VaultEntry, revealed: boolean) {
  return entry.sensitive && !revealed ? "••••••••" : entry.value;
}

export function deriveComposites(entries: VaultEntry[], profileId: string) {
  const fields = entries.filter(entry => entry.profileId === profileId);
  const composite = (key: string, keys: string[], join: string) => {
    const parts = keys.flatMap(k => fields.find(entry => entry.key === k) ?? []);
    return { key, value: parts.map(entry => entry.value).join(join), sensitive: parts.some(entry => entry.sensitive) };
  };
  return [
    composite("full_name", ["first_name", "middle_name", "last_name"], " "),
    composite("full_address", ["street_line1", "street_line2", "city", "state", "postal_code", "country"], ", "),
  ].filter(entry => entry.value);
}

interface BrowserRecord { revision: string; data: VaultData | null }
const row = "saved-info";
const emptyRecord: BrowserRecord = { revision: "empty", data: null };
const changeEvent = "folio:vault-changed";
let channel: BroadcastChannel | undefined;

function browserChannel() {
  if (!channel && typeof BroadcastChannel !== "undefined") channel = new BroadcastChannel(changeEvent);
  return channel;
}

async function browserLoad(): Promise<VaultSnapshot & { data: VaultData }> {
  const { revision, data } = (await tx<BrowserRecord | undefined>("readonly", store => store.get(row), VAULT)) ?? emptyRecord;
  const vault = data ?? emptyVault();
  return { status: { revision, backend: "browser", encrypted: false, locked: false, exists: data !== null,
    profileCount: vault.profiles.length, entryCount: vault.entries.length }, data: vault };
}

async function browserSave(data: VaultData | null, revision: string) {
  if (data) serializeVault(data);
  const db = await openFolioDatabase();
  // Compare and write in the same IndexedDB transaction so two browser tabs cannot lose each other's changes.
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(VAULT, "readwrite");
    const store = transaction.objectStore(VAULT);
    const request = store.get(row);
    let conflict = false;
    request.onsuccess = () => {
      if ((request.result ?? emptyRecord).revision !== revision) {
        conflict = true;
        transaction.abort();
      } else {
        store.put({ revision: crypto.randomUUID(), data }, row);
      }
    };
    transaction.onabort = () => reject(conflict ? new Error(VAULT_CONFLICT) : transaction.error ?? new Error("Couldn't save information."));
    transaction.oncomplete = () => resolve();
  });
  window.dispatchEvent(new Event(changeEvent));
  browserChannel()?.postMessage(null);
}

const browserVault: VaultBridge = {
  status: async () => (await browserLoad()).status,
  load: browserLoad,
  save: browserSave,
  unlock: async () => { throw new Error("The browser vault has no passphrase lock."); },
  export: async (revision, passphrase) => {
    const { status, data } = await browserLoad();
    if (status.revision !== revision) throw new Error(VAULT_CONFLICT);
    return exportVault(data, passphrase);
  },
  import: async (text, revision, passphrase) => browserSave(await importVault(text, passphrase), revision),
  clear: revision => browserSave(null, revision),
  onChanged(callback) {
    const bus = browserChannel();
    window.addEventListener(changeEvent, callback);
    bus?.addEventListener("message", callback);
    return () => {
      window.removeEventListener(changeEvent, callback);
      bus?.removeEventListener("message", callback);
    };
  },
};

export function vaultStore(): VaultBridge {
  return window.folioDesktop ? window.folioDesktop.vault : browserVault;
}

export function vaultStatusText(status: VaultStatus) {
  switch (status.backend) {
    case "browser": return "Browser storage is not encrypted by Fillio or the operating system keyring.";
    case "unavailable": return "System encryption is unavailable. Set up a passphrase to start saving information.";
    case "unreadable": return "The vault file could not be read. To start over, clear saved info in Settings → Storage.";
    case "unchecked": return "Fillio checks available encryption when you open the vault.";
    case "os": return status.locked ? "System-encrypted vault is locked. Check your system keyring and try again."
      : status.encrypted ? "Encrypted by your operating system." : "New information will be encrypted by your operating system.";
    case "passphrase": return status.locked ? "Passphrase-encrypted vault is locked." : "Encrypted with your vault passphrase.";
  }
}
