// Shared by the browser vault and the desktop IPC boundary.
export const MAX_VAULT_BYTES = 2 * 1024 * 1024;
export const MAX_VAULT_FILE = 3 * 1024 * 1024;
export const VAULT_CONFLICT = "Saved information changed. Review the latest vault and try again.";
export const MAX_ALIASES = 30;
export const MAX_ALIAS_LENGTH = 120;
export const vaultKinds = Object.freeze(["personal", "business", "family", "custom"]);
export const vaultCategories = Object.freeze(["identity", "contact", "address", "work", "ids", "financial", "medical", "dates", "notes", "custom"]);

const utf8 = new TextEncoder();
const invalid = () => new Error("This saved information has an invalid vault format.");
const fields = (value, names) => value && typeof value === "object" && !Array.isArray(value)
  && Object.keys(value).every(key => names.includes(key));
const string = (value, max) => typeof value === "string" && value.length <= max;
const required = (value, max) => string(value, max) && !!value.trim();
const date = value => Number.isSafeInteger(value) && value >= 0;
const id = value => required(value, 128);
const profileFields = ["id", "name", "kind", "isDefault", "createdAt", "updatedAt"];
const entryFields = ["id", "profileId", "category", "key", "label", "value", "aliases", "sensitive", "source", "updatedAt", "lastUsedAt"];

export function emptyVault() {
  return { version: 1, profiles: [], entries: [] };
}

export function serializeVault(data) {
  if (!fields(data, ["version", "profiles", "entries"]) || data.version !== 1
      || !Array.isArray(data.profiles) || data.profiles.length > 200
      || !Array.isArray(data.entries) || data.entries.length > 5000) throw invalid();

  const profiles = new Set();
  let defaults = 0;
  for (const profile of data.profiles) {
    if (!fields(profile, profileFields) || !id(profile.id) || profiles.has(profile.id)
        || !required(profile.name, 120) || !vaultKinds.includes(profile.kind) || typeof profile.isDefault !== "boolean"
        || !date(profile.createdAt) || !date(profile.updatedAt)) throw invalid();
    profiles.add(profile.id);
    defaults += Number(profile.isDefault);
  }
  if (defaults !== Number(profiles.size > 0)) throw invalid();

  const entries = new Set();
  let characters = 0;
  for (const entry of data.entries) {
    if (!fields(entry, entryFields) || !id(entry.id) || entries.has(entry.id) || !profiles.has(entry.profileId)
        || !vaultCategories.includes(entry.category) || !required(entry.key, 120)
        || !required(entry.label, 120) || !required(entry.value, 16000) || !Array.isArray(entry.aliases)
        || entry.aliases.length > MAX_ALIASES || !Array.from(entry.aliases).every(alias => required(alias, MAX_ALIAS_LENGTH))
        || typeof entry.sensitive !== "boolean" || !["manual", "captured", "imported"].includes(entry.source)
        || !date(entry.updatedAt) || (entry.lastUsedAt !== undefined && !date(entry.lastUsedAt))) throw invalid();
    entries.add(entry.id);
    characters += entry.value.length;
    if (characters > MAX_VAULT_BYTES) throw invalid();
  }

  const text = JSON.stringify(data);
  if (utf8.encode(text).length > MAX_VAULT_BYTES) throw new Error("Saved information exceeds the 2 MB vault limit.");
  return text;
}

export function parseVault(text) {
  const data = parseJson(text, MAX_VAULT_BYTES);
  serializeVault(data);
  return data;
}

export function parseJson(text, limit = MAX_VAULT_FILE) {
  if (!string(text, limit) || utf8.encode(text).length > limit) throw new Error("This vault file is too large.");
  try { return JSON.parse(text); } catch { throw invalid(); }
}

export function checkPassphrase(passphrase, creating = false) {
  if (!required(passphrase, 1024) || (creating && passphrase.trim().length < 12)) {
    throw new Error(creating ? "Use a passphrase with at least 12 characters." : "Enter the passphrase.");
  }
}

const backupFormat = "fillio-vault-backup";
const backupContext = utf8.encode(backupFormat + ":1");

function base64(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

function unbase64(text) {
  if (typeof text !== "string" || text.length % 4) throw invalid();
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  if (base64(bytes) !== text) throw invalid();
  return bytes;
}

async function backupKey(passphrase, salt, usage) {
  const seed = await crypto.subtle.importKey("raw", utf8.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 600_000, hash: "SHA-256" },
    seed, { name: "AES-GCM", length: 256 }, false, [usage]);
}

export async function exportVault(data, passphrase) {
  const json = serializeVault(data);
  if (passphrase === undefined) return json;
  checkPassphrase(passphrase, true);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await backupKey(passphrase, salt, "encrypt");
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: backupContext }, key, utf8.encode(json));
  return JSON.stringify({ format: backupFormat, version: 1, salt: base64(salt), iv: base64(iv),
    data: base64(new Uint8Array(encrypted)) });
}

function decodeBackup(backup) {
  if (!fields(backup, ["format", "version", "salt", "iv", "data"]) || backup.version !== 1) throw invalid();
  try {
    const salt = unbase64(backup.salt);
    const iv = unbase64(backup.iv);
    const ciphertext = unbase64(backup.data);
    if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 16 || ciphertext.length > MAX_VAULT_BYTES + 16) throw invalid();
    return { salt, iv, ciphertext };
  } catch { throw invalid(); }
}

export function isEncryptedBackup(text) {
  const backup = parseJson(text);
  if (backup?.format !== backupFormat) return false;
  decodeBackup(backup);
  return true;
}

export async function importVault(text, passphrase) {
  const backup = parseJson(text);
  if (backup?.format !== backupFormat) return parseVault(text);
  const { salt, iv, ciphertext } = decodeBackup(backup);
  checkPassphrase(passphrase);
  const key = await backupKey(passphrase, salt, "decrypt");
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: backupContext }, key, ciphertext);
  } catch {
    throw new Error("Couldn't unlock this backup. Check its passphrase and try again.");
  }
  let json;
  try { json = new TextDecoder("utf-8", { fatal: true }).decode(plain); } catch { throw invalid(); }
  return parseVault(json);
}
