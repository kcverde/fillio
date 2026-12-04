import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";

const SECRET_TAX_ID = "987-65-4321";

async function buildFormFixturePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();

  page.drawText("APPLICANT INTAKE FORM", { x: 48, y: 740, size: 16, font });

  page.drawText("Full Name:", { x: 48, y: 690, size: 11, font });
  const fullName = form.createTextField("full_name");
  fullName.addToPage(page, { x: 170, y: 684, width: 220, height: 22 });

  page.drawText("Internal Ref Code:", { x: 48, y: 644, size: 11, font });
  const secretField = form.createTextField("f1_opaque_ref");
  secretField.addToPage(page, { x: 170, y: 638, width: 220, height: 22 });

  page.drawText("State:", { x: 48, y: 598, size: 11, font });
  const state = form.createDropdown("state");
  state.addOptions(["CA", "NY", "TX"]);
  state.addToPage(page, { x: 170, y: 592, width: 120, height: 22 });

  const agree = form.createCheckBox("agree_terms");
  agree.addToPage(page, { x: 48, y: 550, width: 16, height: 16 });
  page.drawText("Confirm details are accurate", { x: 72, y: 553, size: 11, font });

  return Buffer.from(await doc.save()).toString("base64");
}

export async function checkFormFill(app, page, userData) {
  const outboundBodies = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "form-mapper" }] }));
      }
      if (req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end(); }
      outboundBodies.push(body);
      const parsedBody = JSON.parse(body);
      const userPayload = JSON.parse(parsedBody.messages[1].content);
      const secretField = userPayload.fields.find(f => f.fieldName === "f1_opaque_ref");
      const agreeField = userPayload.fields.find(f => f.fieldName === "agree_terms");
      const taxEntry = userPayload.vault.find(v => v.key === "tax_id");
      const responseJson = JSON.stringify({
        mappings: [
          ...(secretField && taxEntry ? [{
            fieldId: secretField.id,
            vaultEntryId: taxEntry.id,
            value: null,
            transform: "ssn_dashed",
            confidence: "high",
            reason: "Mapped opaque reference field to protected Tax ID",
          }] : []),
          ...(agreeField ? [{
            fieldId: agreeField.id,
            vaultEntryId: null,
            value: true,
            confidence: "high",
            reason: "Confirm accuracy",
          }] : []),
        ],
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: responseJson }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const host = `folio-local.test:${server.address().port}`;
  const pdfBase64 = await buildFormFixturePdf();

  await app.evaluate(({ safeStorage, dialog }) => {
    const methods = ["isAsyncEncryptionAvailable", "encryptStringAsync", "decryptStringAsync"];
    if (process.platform === "linux") methods.push("getSelectedStorageBackend");
    const original = Object.fromEntries(methods.map(name => [name, safeStorage[name]]));
    safeStorage.isAsyncEncryptionAvailable = async () => true;
    if (process.platform === "linux") safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
    safeStorage.encryptStringAsync = async value => Buffer.from(value).map(b => b ^ 128);
    safeStorage.decryptStringAsync = async bytes => ({ result: Buffer.from(bytes).map(b => b ^ 128).toString() });
    const ask = dialog.showMessageBox;
    dialog.showMessageBox = async () => ({ response: 0 });
    globalThis.formFillSmokeRestore = () => {
      Object.assign(safeStorage, original);
      dialog.showMessageBox = ask;
    };
  });

  try {
    // Seed Vault entries and configure custom endpoint through the real preload bridges.
    await page.window.evaluate(async ({ baseUrl, secretTaxId }) => {
      const snap = await window.folioDesktop.vault.load();
      const now = Date.now();
      const profileId = "smoke-profile-personal";
      await window.folioDesktop.vault.save({
        version: 1,
        profiles: [{ id: profileId, name: "Personal", kind: "personal", isDefault: true, createdAt: now, updatedAt: now }],
        entries: [
          { id: "e-first", profileId, category: "identity", key: "first_name", label: "First name", value: "Ada", aliases: [], sensitive: false, source: "manual", updatedAt: now },
          { id: "e-last", profileId, category: "identity", key: "last_name", label: "Last name", value: "Lovelace", aliases: [], sensitive: false, source: "manual", updatedAt: now },
          { id: "e-state", profileId, category: "address", key: "state", label: "State", value: "California", aliases: [], sensitive: false, source: "manual", updatedAt: now },
          { id: "e-tax", profileId, category: "ids", key: "tax_id", label: "Tax ID", value: secretTaxId, aliases: [], sensitive: true, source: "manual", updatedAt: now },
        ],
      }, snap.status.revision);

      const saved = await window.folioDesktop.ai.customEndpoint("save", { baseUrl, key: "" });
      if (!saved.ok) throw new Error(saved.error || "Failed to save custom endpoint");
      localStorage.setItem("folio:ai-provider", "custom");
      localStorage.setItem("folio:ai-model:custom", "form-mapper");
      window.dispatchEvent(new Event("folio:ai-preferences"));
    }, { baseUrl: `http://${host}/v1`, secretTaxId: SECRET_TAX_ID });

    // Open the synthetic AcroForm PDF.
    await app.evaluate(({ webContents }, bytes) => {
      const target = webContents.getAllWebContents().find(c => c.getURL().startsWith("app://folio/"));
      target.send("folio:open-file", { name: "Intake Form.pdf", data: Buffer.from(bytes, "base64") });
    }, pdfBase64);

    await page.window.waitForFunction(() => document.title.startsWith("Intake Form.pdf"));
    await page.locator(".annotationLayer input[name='full_name']").waitFor({ timeout: 20_000 });

    // Form detection banner should appear and open the Fill Form panel.
    const banner = page.getByRole("region", { name: "Form detected" });
    await banner.getByText("Form detected · 4 fields").waitFor();
    await banner.getByRole("button", { name: "Auto-fill", exact: true }).click();

    const panel = page.getByRole("complementary", { name: "Fill Form" });
    await panel.waitFor();
    // Offline local matching should immediately populate Full Name and State.
    await panel.getByLabel("Value for Full Name").waitFor();
    assert.equal(await panel.getByLabel("Value for Full Name").inputValue(), "Ada Lovelace");
    assert.equal(await panel.getByLabel("Value for State").inputValue(), "CA");

    // Run AI mapping via the mocked custom endpoint.
    await panel.getByRole("button", { name: "Map with Custom endpoint" }).click();
    await panel.getByText(/AI mapped 2 fields \(1 resolved locally\)/).waitFor();

    // Critical privacy assertion: the raw secret must NEVER appear in outbound HTTP traffic.
    assert.equal(outboundBodies.length, 1);
    assert.equal(outboundBodies[0].includes(SECRET_TAX_ID), false, "Redacted secret leaked in outbound AI request!");

    // Sensitive AI-mapped value stays masked in review panel until explicitly revealed.
    assert.equal(await panel.getByText(SECRET_TAX_ID).count(), 0);
    await panel.getByRole("button", { name: "Apply selected (4)" }).click();
    await panel.getByText(/Applied 4 fields/).waitFor();

    // Verify rendered annotationLayer DOM inputs updated immediately — including the locally resolved secret.
    assert.equal(await page.locator(".annotationLayer input[name='full_name']").inputValue(), "Ada Lovelace");
    assert.equal(await page.locator(".annotationLayer input[name='f1_opaque_ref']").inputValue(), SECRET_TAX_ID);
    assert.equal(await page.locator(".annotationLayer select[name='state']").inputValue(), "CA");
    assert.equal(await page.locator(".annotationLayer input[name='agree_terms']").isChecked(), true);

    // Save a copy and verify filled values actually persisted inside the saved PDF bytes.
    const savedPath = path.join(userData, "filled-intake-form.pdf");
    await app.evaluate(({ session }, file) => {
      globalThis.formPdfSaved = new Promise(resolve => session.defaultSession.once("will-download", (_, item) => {
        item.setSavePath(file);
        item.once("done", (_, state) => resolve(state));
      }));
    }, savedPath);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: /Save a copy/ }).click();
    assert.equal(await app.evaluate(() => globalThis.formPdfSaved), "completed");

    const savedPdf = await PDFDocument.load(await readFile(savedPath));
    const savedForm = savedPdf.getForm();
    assert.equal(savedForm.getTextField("full_name").getText(), "Ada Lovelace");
    assert.equal(savedForm.getTextField("f1_opaque_ref").getText(), SECRET_TAX_ID);
    assert.deepEqual(savedForm.getDropdown("state").getSelected(), ["CA"]);
    assert.equal(savedForm.getCheckBox("agree_terms").isChecked(), true);

    // Verify atomic Undo restores prior empty/unchecked state.
    await panel.getByRole("button", { name: "Undo last fill" }).click();
    await panel.getByText("Undid last auto-fill.").waitFor();
    assert.equal(await page.locator(".annotationLayer input[name='full_name']").inputValue(), "");
    assert.equal(await page.locator(".annotationLayer input[name='f1_opaque_ref']").inputValue(), "");
    assert.equal(await page.locator(".annotationLayer input[name='agree_terms']").isChecked(), false);

    // Close Fill Form panel and the test document tab.
    await panel.getByRole("button", { name: "Close Fill Form" }).click();
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("button", { name: "Close Intake Form.pdf" }).click();
    console.log("ok  form fill: banner detection, offline local match, redacted AI map, local secret resolve, apply, saved PDF persistence, and undo");
  } finally {
    await page.window.evaluate(async () => {
      try {
        const snap = await window.folioDesktop.vault.status();
        if (snap.exists) await window.folioDesktop.vault.clear(snap.revision);
      } catch {}
      try { await window.folioDesktop.ai.customEndpoint("remove"); } catch {}
      localStorage.setItem("folio:ai-provider", "chatgpt");
      localStorage.setItem("folio:ai-model:custom", "");
      window.dispatchEvent(new Event("folio:ai-preferences"));
    }).catch(() => {});
    await app.evaluate(() => { globalThis.formFillSmokeRestore?.(); delete globalThis.formFillSmokeRestore; }).catch(() => {});
    server.close();
    server.closeAllConnections();
  }
}
