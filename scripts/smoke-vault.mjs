import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";

const value = "fixture-vault-000000000";
const multilineValue = value + "\nfixture-secondary-line";
const passphrase = "fixture vault passphrase";

export async function checkVaultPersistence(app, page, userData) {
  // Avoid a system keyring prompt in a hidden run. The real scrypt/AES and disk path are still exercised.
  await app.evaluate(({ safeStorage }) => {
    const availability = safeStorage.isAsyncEncryptionAvailable;
    globalThis.restoreVaultAvailability = () => { safeStorage.isAsyncEncryptionAvailable = availability; };
    safeStorage.isAsyncEncryptionAvailable = async () => false;
  });
  const welcome = page.getByRole("button", { name: "My Info / Vault", exact: true });
  const modal = page.getByRole("dialog", { name: "My Info / Vault" });
  try {
    await welcome.click();
    await modal.getByRole("button", { name: "Set vault passphrase" }).click();
    await modal.getByLabel("Vault passphrase", { exact: true }).fill(passphrase);
    await modal.getByLabel("Confirm passphrase").fill(passphrase);
    await modal.getByRole("button", { name: "Set passphrase", exact: true }).click();
    await modal.getByRole("button", { name: "Add profile" }).click();
    await modal.getByLabel("Profile name").fill("Example Studio");
    await modal.getByLabel("Profile type").selectOption("business");
    await modal.getByRole("button", { name: "Save profile" }).click();
    await modal.getByLabel("Quick add").selectOption("tax_id");
    assert.equal(await modal.getByLabel("Value", { exact: true }).getAttribute("type"), "password");
    await modal.getByLabel("Value", { exact: true }).fill(value);
    await modal.getByRole("button", { name: "Save entry" }).click();
    const edit = modal.getByRole("button", { name: "Edit Tax ID", exact: true });
    const field = modal.getByLabel("Value", { exact: true });
    await edit.click();
    await modal.getByRole("button", { name: "Reveal value", exact: true }).click();
    await field.fill(multilineValue);
    await modal.getByLabel("Label", { exact: true }).fill("Example Tax ID");
    await modal.getByRole("button", { name: "Save entry" }).click();
    await modal.getByRole("button", { name: "Edit Example Tax ID", exact: true }).click();
    assert.equal(await field.getAttribute("readonly"), "");
    assert.equal(await field.inputValue(), "••••••••");
    await modal.getByLabel("Aliases").fill("Tax number, Identifier");
    await modal.getByRole("button", { name: "Save entry" }).click();
    const hidden = modal.getByText("Sensitive value hidden", { exact: true });
    await hidden.waitFor();
    assert.equal(await modal.getByText("fixture-secondary-line", { exact: false }).count(), 0);
    const bytes = await readFile(path.join(userData, "vault", "vault.bin"));
    assert.ok(!bytes.includes(value));
    assert.equal(JSON.parse(bytes).backend, "passphrase");

    await page.reload();
    await welcome.click();
    await hidden.waitFor();
    assert.equal(await modal.getByText("fixture-secondary-line", { exact: false }).count(), 0);
    await modal.getByRole("button", { name: "Reveal Example Tax ID", exact: true }).click();
    await modal.getByText("fixture-secondary-line", { exact: false }).waitFor();
    assert.ok((await modal.getByRole("listitem").textContent()).includes(multilineValue));
    await modal.getByRole("button", { name: "Lock vault" }).click();
    await modal.getByLabel("Vault passphrase", { exact: true }).fill(passphrase);
    await modal.getByRole("button", { name: "Unlock", exact: true }).click();
    await hidden.waitFor();
    assert.equal(await modal.getByText("fixture-secondary-line", { exact: false }).count(), 0);
    await modal.getByRole("button", { name: "Close", exact: true }).click();
    console.log("ok  vault stores encrypted information, persists across reload, and remasks on reopen");
  } finally { await app.evaluate(() => globalThis.restoreVaultAvailability()); }
}

export async function checkVaultInReader(app, page, userData) {
  const more = page.getByRole("button", { name: "More", exact: true });
  const modal = page.getByRole("dialog", { name: "My Info / Vault" });
  const toolbar = page.getByRole("button", { name: "My Info / Vault", exact: true });
  await toolbar.click();
  await modal.getByRole("button", { name: "Reveal Example Tax ID", exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await toolbar.evaluate(button => button === document.activeElement), true);
  await more.click();
  await page.getByRole("menuitem", { name: "My Info / Vault" }).click();
  await modal.getByRole("button", { name: "Close", exact: true }).click();
  await more.click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("button", { name: "Storage", exact: true }).click();
  const storage = settings.getByRole("region", { name: "Saved information vault" });
  await storage.getByText("1 profile · 1 entry").waitFor();
  await storage.getByRole("button", { name: "Export vault" }).click();
  await modal.getByRole("heading", { name: "Export saved information" }).waitFor();
  const backupPath = path.join(userData, "fillio-vault.encrypted.json");
  await app.evaluate(({ session }, file) => {
    globalThis.vaultBackupSaved = new Promise(resolve => session.defaultSession.once("will-download", (_, item) => {
      item.setSavePath(file);
      item.once("done", (_, state) => resolve(state));
    }));
  }, backupPath);
  await modal.getByLabel("Backup passphrase", { exact: true }).fill(passphrase);
  await modal.getByLabel("Confirm backup passphrase", { exact: true }).fill(passphrase);
  await modal.getByRole("button", { name: "Download backup" }).click();
  await modal.getByText("Backup exported.", { exact: true }).waitFor();
  assert.equal(await app.evaluate(() => globalThis.vaultBackupSaved), "completed");
  const backup = await readFile(backupPath, "utf8");
  assert.equal(JSON.parse(backup).format, "fillio-vault-backup");
  assert.ok(!backup.includes(value));
  await modal.getByRole("button", { name: "Close", exact: true }).click();
  await storage.getByRole("button", { name: "Import vault" }).click();
  await modal.getByRole("heading", { name: "Import saved information" }).waitFor();
  await modal.getByLabel("Vault backup file").setInputFiles(backupPath);
  await modal.getByLabel("Backup passphrase", { exact: true }).fill(passphrase);
  await modal.getByRole("button", { name: "Replace saved information" }).click();
  await modal.getByText("Backup imported.", { exact: true }).waitFor();
  await modal.getByText("Sensitive value hidden", { exact: true }).waitFor();
  await modal.getByRole("button", { name: "Close", exact: true }).click();
  await storage.getByRole("button", { name: "Clear saved info" }).click();
  await storage.getByRole("button", { name: "Cancel", exact: true }).click();
  await storage.getByText("1 profile · 1 entry").waitFor();
  await storage.getByRole("button", { name: "Clear saved info" }).click();
  await storage.getByRole("button", { name: "Clear vault", exact: true }).click();
  await storage.getByText("0 profiles · 0 entries").waitFor();
  await settings.getByRole("button", { name: "Close", exact: true }).click();
  console.log("ok  vault is available in the reader and Storage settings, with encrypted backup restore and confirmed clear");
}
