const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { secureStorageAvailable, serial } = require("./chat-completions.cjs");
const { readRegular } = require("./document-files.cjs");

const format = import("./vault-format.mjs");
const context = Buffer.from("fillio-vault:scrypt-aes-gcm:1");
const lockedError = () => new Error("Unlock saved information before continuing.");
const scrypt = promisify(crypto.scrypt);
const deriveKey = (passphrase, salt) => scrypt(passphrase, salt, 32, {
  N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024,
});

function encrypt(text, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(context);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
  return { iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), data: data.toString("base64") };
}

function decrypt(record, key) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(record.iv, "hex"));
  decipher.setAAD(context);
  decipher.setAuthTag(Buffer.from(record.tag, "hex"));
  return Buffer.concat([decipher.update(Buffer.from(record.data, "base64")), decipher.final()]).toString("utf8");
}

function isRecord(record) {
  if (record?.version !== 1 || typeof record.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(record.data)) return false;
  const hex = (value, length) => typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value);
  return record.backend === "os" || (record.backend === "passphrase" && hex(record.salt, 32) && hex(record.iv, 24) && hex(record.tag, 32));
}

function createVault({ dir, safeStorage, changed, platform = process.platform }) {
  const file = path.join(dir, "vault.bin");
  const run = serial();
  let key = null;
  let salt = null;
  let emptyRevision = crypto.randomUUID();
  let knownEmptyBackend;
  let knownOsStatus;
  let quitting = false;

  function forgetKey() {
    key?.fill(0);
    key = salt = null;
  }

  async function osAvailable() {
    try {
      return await secureStorageAvailable(safeStorage, platform)
        && (platform !== "linux" || ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(safeStorage.getSelectedStorageBackend()));
    } catch { return false; }
  }

  // Chromium uses a shared v10 key on Linux even when a selected keyring fails to provide a key.
  const weakCiphertext = (bytes, plain) => !bytes?.length
    || (platform === "linux" && bytes.subarray(0, 3).toString() === "v10")
    || (plain !== undefined && bytes.equals(Buffer.from(plain)));

  async function emptyBackend() {
    if (!await osAvailable()) return "unavailable";
    if (platform !== "linux") return "os";
    try {
      const probe = "Fillio vault keyring check";
      if (!weakCiphertext(await safeStorage.encryptStringAsync(probe), probe)) return "os";
    } catch { /* No usable keyring. */ }
    return "unavailable";
  }

  async function read(passive = false) {
    const { MAX_VAULT_FILE, parseJson, emptyVault, parseVault } = await format;
    let bytes;
    try { bytes = await readRegular(file, MAX_VAULT_FILE); }
    catch (error) {
      if (error.code !== "ENOENT") {
        const stat = await fs.lstat(file, { bigint: true }).catch(() => null);
        if (!stat) throw new Error("Couldn't read the saved information file.");
        const revision = `unreadable-${stat.ino}-${stat.size}-${stat.ctimeNs}`;
        return { revision, backend: "unreadable", record: {}, data: null };
      }
      const backend = passive ? knownEmptyBackend ?? "unchecked" : (knownEmptyBackend = await emptyBackend());
      return { revision: emptyRevision, backend, record: null, data: backend === "os" ? emptyVault() : null };
    }
    const revision = crypto.createHash("sha256").update(bytes).digest("hex");
    let record;
    try { record = parseJson(bytes.toString("utf8")); } catch {}
    if (!isRecord(record)) return { revision, backend: "unreadable", record: {}, data: null };

    const ciphertext = record.backend === "os" ? Buffer.from(record.data, "base64") : null;
    if (ciphertext && weakCiphertext(ciphertext)) return { revision, backend: "unreadable", record, data: null };
    if (ciphertext && passive) {
      // Settings can show the last known counts without prompting for keyring access.
      return { revision, backend: "os", record, data: null, cached: knownOsStatus?.revision === revision ? knownOsStatus : null };
    }
    let data = null;
    try {
      if (record.backend === "passphrase" && key && salt === record.salt) data = parseVault(decrypt(record, key));
      if (ciphertext && await osAvailable()) {
        const { result } = await safeStorage.decryptStringAsync(ciphertext);
        if (typeof result === "string" && !weakCiphertext(ciphertext, result)) data = parseVault(result);
      }
    } catch { /* Leave the file intact if its key or contents cannot be read. */ }
    const state = { revision, backend: record.backend, record, data };
    if (ciphertext) knownOsStatus = status(state);
    return state;
  }

  function status({ revision, backend, record, data, cached }) {
    return cached ?? { revision, backend, exists: !!record, encrypted: !!record && (backend === "os" || backend === "passphrase"),
      locked: !data && backend !== "unchecked",
      profileCount: data?.profiles.length ?? (record ? null : 0), entryCount: data?.entries.length ?? (record ? null : 0) };
  }

  async function current(revision, passive) {
    const state = await read(passive);
    if (state.revision !== revision) throw new Error((await format).VAULT_CONFLICT);
    return state;
  }

  async function write(record) {
    const temp = file + "." + crypto.randomUUID() + ".tmp";
    const text = JSON.stringify(record);
    try {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.writeFile(temp, text, { flag: "wx", mode: 0o600 });
      await fs.rename(temp, file);
      return crypto.createHash("sha256").update(text).digest("hex");
    } catch {
      throw new Error("Couldn't save information on this device.");
    } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
  }

  async function save(data, state) {
    if (!state.data) throw lockedError();
    const text = (await format).serializeVault(data);
    let record;
    if (state.backend === "passphrase") {
      record = { version: 1, backend: "passphrase", salt, ...encrypt(text, key) };
    } else {
      let encrypted;
      try {
        if (!await osAvailable()) throw lockedError();
        encrypted = await safeStorage.encryptStringAsync(text);
        if (weakCiphertext(encrypted, text)) throw lockedError();
      } catch {
        throw new Error("System encryption is unavailable. Unlock the system keyring or set up a passphrase for an empty vault.");
      }
      record = { version: 1, backend: "os", data: encrypted.toString("base64") };
    }
    const revision = await write(record);
    if (record.backend === "os") knownOsStatus = status({ revision, backend: "os", record, data });
    changed();
  }

  return {
    status: () => run(async () => status(await read(true))),
    load: () => run(async () => {
      const state = await read();
      return { status: status(state), data: state.data };
    }),
    save: (data, revision) => run(async () => save(data, await current(revision))),
    unlock: (passphrase, revision) => run(async () => {
      const state = await current(revision, true);
      if (passphrase === null) {
        forgetKey();
        changed();
        return;
      }
      const { checkPassphrase, serializeVault, emptyVault, parseVault } = await format;
      if (state.backend === "unreadable") throw new Error("The vault file could not be read.");
      if (state.record && state.backend !== "passphrase") throw new Error("This vault uses system encryption.");
      checkPassphrase(passphrase, !state.record);
      const nextSalt = state.record?.salt ?? crypto.randomBytes(16).toString("hex");
      const nextKey = await deriveKey(passphrase, Buffer.from(nextSalt, "hex"));
      try {
        if (quitting) { nextKey.fill(0); return; }
        if (state.record) {
          try { parseVault(decrypt(state.record, nextKey)); }
          catch { throw new Error("Couldn't unlock saved information. Check your passphrase and try again."); }
        } else {
          await write({ version: 1, backend: "passphrase", salt: nextSalt, ...encrypt(serializeVault(emptyVault()), nextKey) });
        }
      } catch (error) {
        nextKey.fill(0);
        throw error;
      }
      if (quitting) { nextKey.fill(0); return; }
      forgetKey();
      key = nextKey;
      salt = nextSalt;
      changed();
    }),
    export: (revision, passphrase) => run(async () => {
      const { data } = await current(revision);
      if (!data) throw lockedError();
      return (await format).exportVault(data, passphrase);
    }),
    import: (text, revision, passphrase) => run(async () => {
      const state = await current(revision);
      if (!state.data) throw lockedError();
      await save(await (await format).importVault(text, passphrase), state);
    }),
    clear: revision => run(async () => {
      await current(revision, true);
      try { await fs.rm(file, { force: true }); } catch { throw new Error("Couldn't clear saved information."); }
      forgetKey();
      emptyRevision = crypto.randomUUID();
      knownOsStatus = knownEmptyBackend = undefined;
      changed();
    }),
    close: () => run(forgetKey),
    quit: () => { quitting = true; forgetKey(); },
  };
}

function registerVault(handle, { app, safeStorage, changed }) {
  const { close, quit, ...handlers } = createVault({ dir: path.join(app.getPath("userData"), "vault"), safeStorage, changed });
  for (const [action, listener] of Object.entries(handlers)) {
    handle(`folio:vault-${action}`, (event, ...args) => {
      if (event.senderFrame !== event.sender.mainFrame) throw new Error("Untrusted sender");
      return listener(...args);
    });
  }
  return { close, quit };
}

module.exports = { createVault, registerVault };
