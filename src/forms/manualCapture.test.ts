import { describe, expect, it } from "vitest";
import type { VaultData } from "../vault/types";
import { classifyCapturedField } from "./classifyField";
import { matchFieldsLocally } from "./localMatch";
import {
  applyCaptureSelections,
  buildCaptureCandidates,
  buildLearnedAliases,
  createCaptureBaseline,
  isTrivialCaptureValue,
  type CapturedObservation,
} from "./manualCapture";
import type { FormField } from "./types";

const baseVault: VaultData = {
  version: 1,
  profiles: [
    { id: "p1", name: "Personal", kind: "personal", isDefault: true, createdAt: 1, updatedAt: 1 },
  ],
  entries: [
    { id: "e-first", profileId: "p1", category: "identity", key: "first_name", label: "First name", value: "Ada", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-last", profileId: "p1", category: "identity", key: "last_name", label: "Last name", value: "Lovelace", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-email", profileId: "p1", category: "contact", key: "email", label: "Email", value: "ada@old.test", aliases: ["contact mail"], sensitive: false, source: "manual", updatedAt: 1 },
  ],
};

const obs = (over: Partial<CapturedObservation>): CapturedObservation => ({
  id: over.id ?? "f1",
  sourceKind: "acroform",
  fieldId: over.fieldId ?? over.id ?? "f1",
  fieldName: over.fieldName ?? "f1",
  label: over.label ?? "Field",
  alternativeText: "",
  nearbyText: "",
  sectionHeading: "",
  page: 1,
  value: over.value ?? "",
  fieldKind: "text",
  ...over,
});

describe("forms/classifyField", () => {
  it("classifies common fields and auto-flags sensitive ID/financial patterns offline", () => {
    const ssn = classifyCapturedField({ fieldName: "f1_02", label: "f1_02", value: "123-45-6789" });
    expect(ssn.category).toBe("ids");
    expect(ssn.key).toBe("ssn");
    expect(ssn.sensitive).toBe(true);
    expect(ssn.crypticLabel).toBe(true);

    const ein = classifyCapturedField({ fieldName: "org_ein", label: "Federal EIN", value: "12-3456789" });
    expect(ein.category).toBe("ids");
    expect(ein.key).toBe("tax_id");
    expect(ein.sensitive).toBe(true);

    const phone = classifyCapturedField({ fieldName: "direct_tel", label: "Direct Line", value: "(415) 555-0199" });
    expect(phone.category).toBe("contact");
    expect(phone.key).toBe("phone");
    expect(phone.sensitive).toBe(false);

    const passport = classifyCapturedField({ fieldName: "doc_num", label: "Passport Number", value: "A12345678" });
    expect(passport.category).toBe("ids");
    expect(passport.sensitive).toBe(true);
  });
});

describe("forms/manualCapture", () => {
  it("filters baseline values, auto-filled values, trivial noise, and already-stored vault values", () => {
    const initialFields: FormField[] = [
      {
        id: "f-prefilled", widgetId: "f-prefilled", widgetIds: ["f-prefilled"],
        fieldName: "city", kind: "text", page: 1, rect: [0, 0, 100, 20],
        label: "City", alternativeText: "", nearbyText: "", sectionHeading: "",
        readOnly: false, required: false, currentValue: "London",
      },
      {
        id: "f-autofilled", widgetId: "f-autofilled", widgetIds: ["f-autofilled"],
        fieldName: "phone", kind: "text", page: 1, rect: [0, 0, 100, 20],
        label: "Phone", alternativeText: "", nearbyText: "", sectionHeading: "",
        readOnly: false, required: false, currentValue: "",
      },
    ];
    const baseline = createCaptureBaseline(initialFields, ["ft-old"]);
    const appliedByFillio = new Map([["f-autofilled", "(415) 555-0100"]]);

    const candidates = buildCaptureCandidates({
      baseline,
      appliedByFillio,
      dismissedIds: new Set(["f-dismissed"]),
      vault: baseVault,
      profileId: "p1",
      observations: [
        // Unchanged baseline value -> ignored
        obs({ id: "f-prefilled", fieldName: "city", label: "City", value: "London" }),
        // Untouched auto-filled value -> ignored
        obs({ id: "f-autofilled", fieldName: "phone", label: "Phone", value: "(415) 555-0100" }),
        // Dismissed -> ignored
        obs({ id: "f-dismissed", fieldName: "city", label: "City", value: "Paris" }),
        // Already stored as derived full_name composite -> ignored
        obs({ id: "f-fullname", fieldName: "full_name", label: "Full Name", value: "Ada Lovelace" }),
        // 1-char noise on generic text -> ignored
        obs({ id: "f-noise", fieldName: "notes", label: "Notes", value: "x" }),
        // Meaningful 1-char middle initial -> kept
        obs({ id: "f-mi", fieldName: "middle_initial", label: "Middle Initial", value: "A", maxLen: 1 }),
        // Pre-existing FreeText -> ignored
        obs({ id: "freetext:ft-old", sourceKind: "freetext", fieldId: "ft-old", fieldName: "City", label: "City", value: "Old" }),
        // Newly added FreeText near label -> kept
        obs({ id: "freetext:ft-new", sourceKind: "freetext", fieldId: "ft-new", fieldName: "Company", label: "Company", value: "Babbage Labs" }),
      ],
    });

    expect(candidates.map(c => c.id)).toEqual(["f-mi", "freetext:ft-new"]);
    expect(isTrivialCaptureValue(obs({ fieldKind: "checkbox", value: "false" }))).toBe(true);
    expect(isTrivialCaptureValue(obs({ fieldKind: "checkbox", value: "true" }))).toBe(true);
  });

  it("detects add vs update against existing vault entries and re-proposes auto-filled fields when user edits them", () => {
    const baseline = createCaptureBaseline([]);
    const appliedByFillio = new Map([["f-email", "ada@old.test"]]);

    const candidates = buildCaptureCandidates({
      baseline,
      appliedByFillio,
      dismissedIds: new Set(),
      vault: baseVault,
      profileId: "p1",
      observations: [
        // User overrode the auto-filled email with a new address -> update candidate!
        obs({ id: "f-email", fieldName: "contact_mail", label: "Contact Mail", value: "ada@new.test" }),
        // Brand-new sensitive ID -> new candidate flagged sensitive!
        obs({ id: "f-ssn", fieldName: "f1_09", label: "Social Security Number", value: "987-65-4321" }),
      ],
    });

    const emailCandidate = candidates.find(c => c.id === "f-email");
    expect(emailCandidate?.mode).toBe("update");
    expect(emailCandidate?.action).toBe("update");
    expect(emailCandidate?.existingEntryId).toBe("e-email");
    expect(emailCandidate?.existingValue).toBe("ada@old.test");

    const ssnCandidate = candidates.find(c => c.id === "f-ssn");
    expect(ssnCandidate?.mode).toBe("new");
    expect(ssnCandidate?.action).toBe("add");
    expect(ssnCandidate?.sensitive).toBe(true);
  });

  it("records learned aliases on save so repeat forms match locally with zero AI calls", () => {
    const phoneObs = obs({
      id: "f-tel",
      fieldName: "x_custom_tel_7",
      label: "Direct Callback Line",
      value: "(415) 555-0199",
    });

    const candidates = buildCaptureCandidates({
      baseline: createCaptureBaseline([]),
      appliedByFillio: new Map(),
      dismissedIds: new Set(),
      vault: baseVault,
      profileId: "p1",
      observations: [phoneObs],
    });

    expect(candidates).toHaveLength(1);
    const { nextVault, savedCount } = applyCaptureSelections(baseVault, "p1", candidates, 100);
    expect(savedCount).toBe(1);

    const savedEntry = nextVault.entries.find(e => e.source === "captured");
    expect(savedEntry).toBeDefined();
    expect(savedEntry?.value).toBe("(415) 555-0199");
    expect(savedEntry?.aliases.some(a => a.toLowerCase().includes("direct callback line"))).toBe(true);
    expect(buildLearnedAliases(["Existing"], phoneObs, "Phone")).toContain("Direct Callback Line");

    // Second PDF with the same unusual label should now match offline via the learned alias.
    const secondPdfField: FormField = {
      id: "f2_tel",
      widgetId: "f2_tel",
      widgetIds: ["f2_tel"],
      fieldName: "f2_01",
      kind: "text",
      page: 1,
      rect: [0, 0, 120, 20],
      label: "Direct Callback Line",
      alternativeText: "",
      nearbyText: "",
      sectionHeading: "",
      readOnly: false,
      required: false,
      currentValue: "",
    };
    const matched = matchFieldsLocally([secondPdfField], nextVault, ["p1"]);
    expect(matched).toHaveLength(1);
    expect(matched[0].value).toBe("(415) 555-0199");
    expect(matched[0].source).toBe("local");
  });
});
