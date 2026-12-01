import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyVault, exportVault, importVault, isEncryptedBackup } from "../../electron/vault-format.mjs";
import { addProfile, deriveComposites, displayValue, matchesEntry, putEntry, removeEntry, removeProfile, renameProfile,
  sensitiveByDefault, vaultStore } from "./store";
import type { VaultEntry } from "./types";

const sample = addProfile(emptyVault(), "Personal", "personal");
const profileId = sample.profiles[0].id;

function field(key: string, value: string, sensitive = false): VaultEntry {
  return { id: key, profileId, key, label: key, value, category: "identity", sensitive,
    aliases: ["Example alias"], source: "manual", updatedAt: 1 };
}

afterEach(() => vi.unstubAllGlobals());

describe("saved information models", () => {
  it("adds, renames and removes profiles and keeps one default", () => {
    const data = addProfile(putEntry(sample, field("first_name", "Casey")), "Shop", "business");
    const renamed = renameProfile(data, data.profiles[1].id, "Studio");
    expect(renamed.profiles.map(profile => profile.name)).toEqual(["Personal", "Studio"]);
    const removed = removeProfile(renamed, profileId);
    expect(removed.profiles[0].isDefault).toBe(true);
    expect(removed.entries).toEqual([]);
  });

  it("edits and deletes entries by identity", () => {
    const first = putEntry(sample, field("first_name", "Casey"));
    const next = putEntry(first, field("first_name", "Riley"));
    expect(next.entries.map(item => item.value)).toEqual(["Riley"]);
    expect(first.entries[0].value).toBe("Casey");
    expect(removeEntry(next, "first_name").entries).toEqual([]);
  });

  it("derives virtual composites by profile and carries sensitive flags", () => {
    const entries = [
      field("first_name", "Casey"), field("last_name", "Example", true),
      field("street_line1", "123 Example Street"), field("city", "Example City"),
      { ...field("postal_code", "12345"), profileId: "other-profile" },
    ];
    expect(deriveComposites(entries, profileId)).toEqual([
      { key: "full_name", value: "Casey Example", sensitive: true },
      { key: "full_address", value: "123 Example Street, Example City", sensitive: false },
    ]);
  });

  it("masks sensitive values and matches aliases without searching secrets", () => {
    const entry = field("tax_id", "private-fixture", true);
    expect(displayValue(entry, false)).toBe("••••••••");
    expect(displayValue(entry, true)).toBe(entry.value);
    expect(matchesEntry(entry, " EXAMPLE ALIAS ")).toBe(true);
    expect(matchesEntry(entry, "private-fixture")).toBe(false);
    expect(sensitiveByDefault("ids")).toBe(true);
    expect(sensitiveByDefault("financial")).toBe(true);
    expect(sensitiveByDefault("custom")).toBe(false);
  });

  it("round trips both backup formats and rejects wrong passwords or invalid references", async () => {
    const data = putEntry(sample, field("first_name", "Casey"));
    const json = await exportVault(data);
    expect(await importVault(json)).toEqual(data);
    const secret = "sample backup passphrase";
    const backup = await exportVault(data, secret);
    expect(isEncryptedBackup(backup)).toBe(true);
    expect(backup).not.toContain("Casey");
    expect(await importVault(backup, secret)).toEqual(data);
    await expect(importVault(backup, "wrong passphrase")).rejects.toThrow("Check its passphrase");
    const envelope = JSON.parse(backup);
    for (const corrupt of [{ ...envelope, salt: null }, { ...envelope, iv: "!" }, { ...envelope, data: "AAAA" },
      { ...envelope, extra: true }, { ...envelope, version: 2 }]) {
      const bad = JSON.stringify(corrupt);
      expect(() => isEncryptedBackup(bad)).toThrow("invalid vault format");
      await expect(importVault(bad)).rejects.toThrow("invalid vault format");
    }
    await expect(importVault(JSON.stringify({ ...data, profiles: [] }))).rejects.toThrow("invalid vault format");
  });
});

it("persists browser changes in IndexedDB and prevents stale saves and import after a clear", async () => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("BroadcastChannel", undefined);
  const store = vaultStore();
  const changed = vi.fn();
  const off = store.onChanged(changed);
  const initial = await store.load();
  expect(initial.status).toMatchObject({ backend: "browser", encrypted: false, profileCount: 0 });
  const result = await Promise.allSettled([store.save(sample, initial.status.revision), store.save(sample, initial.status.revision)]);
  expect(result.map(item => item.status)).toEqual(["fulfilled", "rejected"]);
  const saved = await vaultStore().load();
  expect(saved.data).toEqual(sample);
  expect(saved.status.profileCount).toBe(1);
  const json = await store.export(saved.status.revision);
  await store.clear(saved.status.revision);
  await expect(store.export(saved.status.revision)).rejects.toThrow("changed");
  await expect(store.import(json, saved.status.revision)).rejects.toThrow("changed");
  await store.import(json, (await store.status()).revision);
  expect((await store.load()).data).toEqual(sample);
  expect(changed).toHaveBeenCalledTimes(3);
  off();
});
