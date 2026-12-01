const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createVault } = require("../electron/vault.cjs");

const passphrase = "vault test passphrase";
const value = "private-fixture-value";
const data = { version: 1, profiles: [
  { id: "p", name: "Example", kind: "personal", isDefault: true, createdAt: 1, updatedAt: 1 },
], entries: [
  { id: "e", profileId: "p", category: "ids", key: "tax_id", label: "Tax ID", value, aliases: [], sensitive: true, source: "manual", updatedAt: 1 },
] };

async function fixture(t, safeStorage, platform) {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), "folio-vault-test-"));
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const dir = path.join(parent, "vault");
  let events = 0;
  const open = () => createVault({ dir, safeStorage, platform, changed: () => { events++; } });
  return { open, dir, file: path.join(dir, "vault.bin"), events: () => events };
}

test("OS encryption, atomic saves, status, and stale writer rejection", async t => {
  let availabilityChecks = 0;
  let decryptions = 0;
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => { availabilityChecks++; return true; },
    encryptStringAsync: async text => Buffer.from(text).map(byte => byte ^ 128),
    decryptStringAsync: async bytes => { decryptions++; return { result: bytes.map(byte => byte ^ 128).toString() }; },
  };
  const f = await fixture(t, safeStorage, "darwin");
  const vault = f.open();
  const passive = await vault.status();
  assert.equal(passive.encrypted, false);
  assert.equal(passive.backend, "unchecked");
  assert.equal(availabilityChecks, 0);
  const { status: initial } = await vault.load();
  assert.equal(initial.backend, "os");
  const results = await Promise.allSettled([vault.save(data, initial.revision), vault.save(data, initial.revision)]);
  assert.equal(results[0].status, "fulfilled");
  assert.match(results[1].reason.message, /changed/);
  const bytes = await fs.readFile(f.file);
  assert.ok(!bytes.includes(value));
  assert.deepEqual(await fs.readdir(f.dir), ["vault.bin"]);
  if (process.platform !== "win32") {
    assert.equal((await fs.stat(f.dir)).mode & 0o777, 0o700);
    assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600);
  }
  const restart = f.open();
  const before = [availabilityChecks, decryptions];
  assert.equal((await restart.status()).entryCount, null);
  assert.deepEqual([availabilityChecks, decryptions], before);
  const saved = await restart.load();
  assert.equal((await restart.status()).entryCount, 1);
  assert.deepEqual(saved.data, data);
  assert.equal(saved.status.encrypted, true);
  assert.equal(saved.status.entryCount, 1);
  await assert.rejects(restart.save({ ...data, entries: [{ ...data.entries[0], profileId: "missing" }] }, saved.status.revision), /invalid vault format/);
  assert.deepEqual(await fs.readFile(f.file), bytes);
  assert.equal(f.events(), 1);
  safeStorage.encryptStringAsync = async () => { throw new Error("unavailable"); };
  await assert.rejects(restart.save({ ...data, entries: [] }, saved.status.revision), /System encryption is unavailable/);
  assert.deepEqual(await fs.readFile(f.file), bytes);
  safeStorage.isAsyncEncryptionAvailable = async () => false;
  assert.equal((await restart.load()).data, null);
  await assert.rejects(restart.export(initial.revision), /changed/);
  await assert.rejects(restart.export(saved.status.revision), /Unlock/);
  await restart.clear(saved.status.revision);
  await assert.rejects(fs.stat(f.file), { code: "ENOENT" });
});

test("refuses Linux basic_text and shared ciphertext even when a keyring is selected", async t => {
  let backend = "basic_text";
  let encryptions = 0;
  const f = await fixture(t, {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => backend,
    encryptStringAsync: async () => { encryptions++; return Buffer.from("v10weak storage"); },
  }, "linux");
  const vault = f.open();
  const initial = (await vault.load()).status;
  assert.equal(initial.backend, "unavailable");
  await assert.rejects(vault.save(data, initial.revision), /Unlock/);
  assert.equal(encryptions, 0);
  backend = "gnome_libsecret";
  assert.equal((await vault.status()).backend, "unavailable");
  assert.equal(encryptions, 0);
  assert.equal((await vault.load()).status.backend, "unavailable");
  await assert.rejects(vault.save(data, initial.revision), /Unlock/);
  assert.equal(encryptions, 2);
  await assert.rejects(fs.stat(f.file), { code: "ENOENT" });
  await fs.mkdir(f.dir);
  await fs.writeFile(f.file, JSON.stringify({ version: 1, backend: "os", data: Buffer.from("v10weak storage").toString("base64") }));
  const weak = await vault.status();
  assert.equal(weak.encrypted, false);
  assert.equal(weak.backend, "unreadable");
  assert.equal((await vault.load()).data, null);
  await assert.rejects(vault.unlock(passphrase, weak.revision), /could not be read/);
  await vault.clear(weak.revision);
  assert.equal((await vault.status()).exists, false);
});

test("passphrase fallback authenticates data over restart and restores portable backups", async t => {
  const f = await fixture(t, { isAsyncEncryptionAvailable: async () => false }, "linux");
  const vault = f.open();
  await vault.unlock(passphrase, (await vault.status()).revision);
  await vault.save(data, (await vault.status()).revision);
  assert.ok(!(await fs.readFile(f.file)).includes(value));
  const backup = await vault.export((await vault.status()).revision, passphrase);
  assert.ok(!backup.includes(value));
  const restart = f.open();
  const locked = await restart.load();
  assert.deepEqual(locked.status, { revision: locked.status.revision, backend: "passphrase", encrypted: true,
    exists: true, locked: true, profileCount: null, entryCount: null });
  await assert.rejects(restart.unlock("wrong passphrase", locked.status.revision), /Check your passphrase/);
  await restart.unlock(passphrase, locked.status.revision);
  assert.deepEqual((await restart.load()).data, data);
  vault.quit();
  assert.equal((await vault.load()).data, null);
  await restart.clear(locked.status.revision);
  await restart.unlock(passphrase, (await restart.status()).revision);
  const blank = await restart.status();
  await assert.rejects(restart.import(backup, blank.revision, "wrong"), /Check its passphrase/);
  await restart.import(backup, blank.revision, passphrase);
  assert.deepEqual((await restart.load()).data, data);
  const saved = await restart.status();
  await restart.unlock(null, saved.revision);
  assert.equal((await restart.load()).data, null);
  const tampered = JSON.parse(await fs.readFile(f.file, "utf8"));
  tampered.tag = "00".repeat(16);
  await fs.writeFile(f.file, JSON.stringify(tampered));
  await assert.rejects(restart.unlock(passphrase, (await restart.status()).revision), /Check your passphrase/);
});
