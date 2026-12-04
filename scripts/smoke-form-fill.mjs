import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { PDFDocument, PDFHexString, PDFName, PDFString, rgb, StandardFonts } from "pdf-lib";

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

  page.drawText("Direct Callback Line:", { x: 48, y: 506, size: 11, font });
  const callbackPhone = form.createTextField("direct_callback_line");
  callbackPhone.addToPage(page, { x: 170, y: 500, width: 220, height: 22 });

  return Buffer.from(await doc.save()).toString("base64");
}

async function buildFollowupFormPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();

  page.drawText("FOLLOW-UP FORM", { x: 48, y: 740, size: 16, font });
  page.drawText("Direct Callback Line:", { x: 48, y: 690, size: 11, font });
  const phone = form.createTextField("f2_opaque_callback");
  phone.addToPage(page, { x: 170, y: 684, width: 220, height: 22 });

  return Buffer.from(await doc.save()).toString("base64");
}

async function buildFlatPrintedFormPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([612, 792]);

  page.drawText("FLAT PRINTED APPLICATION", { x: 48, y: 740, size: 16, font });

  // Drawn rule for Full Name
  page.drawText("Full Name:", { x: 48, y: 690, size: 11, font });
  page.drawLine({ start: { x: 116, y: 689 }, end: { x: 340, y: 689 }, thickness: 1, color: rgb(0, 0, 0) });

  // Inline underscore run for Email
  page.drawText("Email: _______________________", { x: 48, y: 646, size: 11, font });

  // Labeled box for City
  page.drawRectangle({ x: 48, y: 565, width: 200, height: 42, borderWidth: 1, borderColor: rgb(0, 0, 0) });
  page.drawText("City", { x: 54, y: 595, size: 8, font });

  // Signature line — should NOT be claimed as a printed form field
  page.drawText("Applicant Signature:", { x: 48, y: 500, size: 11, font });
  page.drawLine({ start: { x: 165, y: 499 }, end: { x: 350, y: 499 }, thickness: 1, color: rgb(0, 0, 0) });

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
          { id: "e-email", profileId, category: "contact", key: "email", label: "Email", value: "ada@example.test", aliases: [], sensitive: false, source: "manual", updatedAt: now },
          { id: "e-city", profileId, category: "address", key: "city", label: "City", value: "London", aliases: [], sensitive: false, source: "manual", updatedAt: now },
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
    await banner.getByText("Form detected · 5 fields").waitFor();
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

    // Close Fill Form panel, then verify Phase 3 manual entry capture + alias learning.
    await panel.getByRole("button", { name: "Close Fill Form" }).click();

    // Auto-filled values were undone; now type a new phone number manually into the empty custom field.
    const manualPhone = "(415) 555-0199";
    const callbackInput = page.locator(".annotationLayer input[name='direct_callback_line']");
    await callbackInput.fill(manualPhone);
    await callbackInput.blur();

    const capturePill = page.getByRole("region", { name: "Save entered form details" });
    await capturePill.getByText("1 new detail entered").waitFor();
    await capturePill.getByRole("button", { name: "Save to Vault", exact: true }).click();

    const captureDialog = page.getByRole("dialog", { name: "Save form details to Vault" });
    await captureDialog.waitFor();
    await captureDialog.getByText(manualPhone).waitFor();
    await captureDialog.getByRole("button", { name: "Save 1 to Vault", exact: true }).click();
    await capturePill.waitFor({ state: "detached" });

    // Open a second form with an opaque field name paired with the same printed label ("Direct Callback Line")
    // and verify instant offline local match via the learned alias (zero AI calls).
    const followupBase64 = await buildFollowupFormPdf();
    await app.evaluate(({ webContents }, bytes) => {
      const target = webContents.getAllWebContents().find(c => c.getURL().startsWith("app://folio/"));
      target.send("folio:open-file", { name: "Follow-up Form.pdf", data: Buffer.from(bytes, "base64") });
    }, followupBase64);
    await page.window.waitForFunction(() => document.title.startsWith("Follow-up Form.pdf"));
    await page.locator(".annotationLayer input[name='f2_opaque_callback']").waitFor({ timeout: 20_000 });
    await page.getByRole("region", { name: "Form detected" }).getByRole("button", { name: "Auto-fill", exact: true }).click();
    const followupPanel = page.getByRole("complementary", { name: "Fill Form" });
    await followupPanel.getByLabel("Value for Direct Callback Line").waitFor();
    assert.equal(await followupPanel.getByLabel("Value for Direct Callback Line").inputValue(), manualPhone);
    // Confirm no additional AI HTTP request was made for the second form.
    assert.equal(outboundBodies.length, 1);

    await followupPanel.getByRole("button", { name: "Close Fill Form" }).click();
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("button", { name: "Close Follow-up Form.pdf" }).click();
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("button", { name: "Close Intake Form.pdf" }).click();
    // Dismiss unsaved-changes confirmation if closing the manually edited Intake Form asks.
    const discard = page.getByRole("dialog").getByRole("button", { name: /Discard|Close without saving/i });
    if (await discard.count()) await discard.click();

    // Phase 4: Flat / non-interactive printed PDF form detection, FreeText placement, Save export, reload persistence, and Undo.
    const flatBase64 = await buildFlatPrintedFormPdf();
    await app.evaluate(({ webContents }, bytes) => {
      const target = webContents.getAllWebContents().find(c => c.getURL().startsWith("app://folio/"));
      target.send("folio:open-file", { name: "Flat Application.pdf", data: Buffer.from(bytes, "base64") });
    }, flatBase64);
    await page.window.waitForFunction(() => document.title.startsWith("Flat Application.pdf"));
    await page.locator(".textLayer span:not(.markedContent)").first().waitFor({ timeout: 20_000 });

    // Open Fill Form from the topbar (SignatureSuggestion may be visible on the page due to the signature line).
    await page.getByRole("button", { name: "Fill Form", exact: true }).click();
    const flatPanel = page.getByRole("complementary", { name: "Fill Form" });
    await flatPanel.getByText("Printed form fields").waitFor();
    await flatPanel.getByLabel("Value for Full Name").waitFor();
    assert.equal(await flatPanel.getByLabel("Value for Full Name").inputValue(), "Ada Lovelace");
    assert.equal(await flatPanel.getByLabel("Value for Email").inputValue(), "ada@example.test");
    assert.equal(await flatPanel.getByLabel("Value for City").inputValue(), "London");

    // Apply printed form fields as editable FreeText annotations.
    await flatPanel.getByRole("button", { name: "Apply selected (3)" }).click();
    await flatPanel.getByText(/Placed 3 editable text boxes/).waitFor();
    const freeTexts = page.locator(".annotationEditorLayer .freeTextEditor");
    await freeTexts.nth(2).waitFor();
    const editorTexts = (await freeTexts.allInnerTexts()).map(t => t.replace(/\u00a0/g, " "));
    assert.ok(editorTexts.some(t => t.includes("Ada Lovelace")), `Expected Ada Lovelace in ${JSON.stringify(editorTexts)}`);
    assert.ok(editorTexts.some(t => t.includes("ada@example.test")));
    assert.ok(editorTexts.some(t => t.includes("London")));

    // Save a copy and verify FreeText annotations were exported into the saved PDF bytes.
    const flatSavedPath = path.join(userData, "filled-flat-application.pdf");
    await app.evaluate(({ session }, file) => {
      globalThis.flatPdfSaved = new Promise(resolve => session.defaultSession.once("will-download", (_, item) => {
        item.setSavePath(file);
        item.once("done", (_, state) => resolve(state));
      }));
    }, flatSavedPath);
    await page.getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: /Save a copy/ }).click();
    assert.equal(await app.evaluate(() => globalThis.flatPdfSaved), "completed");

    const exportedFlat = await PDFDocument.load(await readFile(flatSavedPath));
    const annots = exportedFlat.getPage(0).node.Annots();
    assert.ok(annots, "Exported flat PDF should contain FreeText annotations");
    const contents = annots.asArray().map(ref => {
      const dict = exportedFlat.context.lookup(ref);
      const val = dict?.get?.(PDFName.of("Contents"));
      return val instanceof PDFString || val instanceof PDFHexString ? val.decodeText() : String(val ?? "");
    });
    assert.ok(contents.some(c => c.includes("Ada Lovelace")), `Expected Ada Lovelace in ${JSON.stringify(contents)}`);
    assert.ok(contents.some(c => c.includes("ada@example.test")));
    assert.ok(contents.some(c => c.includes("London")));

    // Close and reopen the exact same flat PDF to verify IndexedDB markup persistence across reopen.
    await flatPanel.getByRole("button", { name: "Close Fill Form" }).click();
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("button", { name: "Close Flat Application.pdf" }).click();
    await app.evaluate(({ webContents }, bytes) => {
      const target = webContents.getAllWebContents().find(c => c.getURL().startsWith("app://folio/"));
      target.send("folio:open-file", { name: "Flat Application.pdf", data: Buffer.from(bytes, "base64") });
    }, flatBase64);
    await page.window.waitForFunction(() => document.title.startsWith("Flat Application.pdf"));
    await page.locator(".annotationEditorLayer .freeTextEditor").nth(2).waitFor({ timeout: 20_000 });
    const reopenedTexts = (await page.locator(".annotationEditorLayer .freeTextEditor").allInnerTexts()).map(t => t.replace(/\u00a0/g, " "));
    assert.ok(reopenedTexts.some(t => t.includes("Ada Lovelace")));

    // Verify Undo removes a newly placed batch cleanly.
    await page.getByRole("button", { name: "Fill Form", exact: true }).click();
    await flatPanel.getByRole("button", { name: "Apply selected (3)" }).click();
    await page.locator(".annotationEditorLayer .freeTextEditor").nth(5).waitFor();
    await flatPanel.getByRole("button", { name: "Undo last fill" }).click();
    await flatPanel.getByText("Undid last auto-fill.").waitFor();
    assert.equal(await page.locator(".annotationEditorLayer .freeTextEditor").count(), 3);

    await flatPanel.getByRole("button", { name: "Close Fill Form" }).click();
    await page.getByRole("tablist", { name: "Open documents" }).getByRole("button", { name: "Close Flat Application.pdf" }).click();
    const flatDiscard = page.getByRole("dialog").getByRole("button", { name: /Discard|Close without saving/i });
    if (await flatDiscard.count()) await flatDiscard.click();
    console.log("ok  form fill, manual capture & flat printed forms: AcroForm, redacted AI, manual capture + alias learning, and printed FreeText fill/save/reopen/undo");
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
