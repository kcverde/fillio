import { describe, expect, it } from "vitest";
import type { VaultData } from "../vault/types";
import { buildVaultCandidates, matchChoiceValue, matchFieldsLocally } from "./localMatch";
import type { FormField } from "./types";

const vault: VaultData = {
  version: 1,
  profiles: [
    { id: "p-personal", name: "Personal", kind: "personal", isDefault: true, createdAt: 1, updatedAt: 1 },
    { id: "p-biz", name: "Studio", kind: "business", isDefault: false, createdAt: 2, updatedAt: 2 },
  ],
  entries: [
    { id: "e-first", profileId: "p-personal", category: "identity", key: "first_name", label: "First name", value: "Ada", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-last", profileId: "p-personal", category: "identity", key: "last_name", label: "Last name", value: "Lovelace", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-email", profileId: "p-personal", category: "contact", key: "email", label: "Email", value: "ada@example.test", aliases: ["contact email"], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-dob", profileId: "p-personal", category: "dates", key: "date_of_birth", label: "Date of birth", value: "1990-03-05", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-state", profileId: "p-personal", category: "address", key: "state", label: "State", value: "California", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-ssn", profileId: "p-personal", category: "ids", key: "ssn", label: "SSN", value: "123-45-6789", aliases: ["social security no"], sensitive: true, source: "manual", updatedAt: 1 },
    { id: "e-note", profileId: "p-personal", category: "notes", key: "bio", label: "Bio", value: "Lives in London", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
    { id: "e-company", profileId: "p-biz", category: "work", key: "company", label: "Company", value: "Analytical Engine LLC", aliases: [], sensitive: false, source: "manual", updatedAt: 2 },
  ],
};

const field = (over: Partial<FormField>): FormField => ({
  id: over.id ?? "f1",
  widgetId: over.id ?? "f1",
  widgetIds: [over.id ?? "f1"],
  fieldName: over.fieldName ?? "f1",
  kind: "text",
  page: 1,
  rect: [0, 0, 100, 20],
  label: over.label ?? "Field",
  alternativeText: "",
  nearbyText: "",
  sectionHeading: "",
  readOnly: false,
  required: false,
  currentValue: "",
  ...over,
});

describe("forms/localMatch", () => {
  it("matches canonical keys, aliases, derived composites, and transforms offline", () => {
    const fields: FormField[] = [
      field({ id: "f-name", fieldName: "f1_01", label: "Full Name" }),
      field({ id: "f-email", fieldName: "email_box", label: "Contact Email" }),
      field({ id: "f-dob", fieldName: "dob", label: "Date of birth (MM/DD/YYYY)" }),
      field({ id: "f-ssn4", fieldName: "ssn_tail", label: "Social Security No (last 4)", maxLen: 4 }),
      field({
        id: "f-state",
        fieldName: "state_select",
        kind: "choice",
        label: "State",
        options: [
          { exportValue: "CA", displayValue: "California" },
          { exportValue: "NY", displayValue: "New York" },
        ],
      }),
    ];

    const proposals = matchFieldsLocally(fields, vault, ["p-personal"]);
    const byId = new Map(proposals.map(p => [p.fieldId, p]));

    expect(byId.get("f-name")?.value).toBe("Ada Lovelace");
    expect(byId.get("f-email")?.value).toBe("ada@example.test");
    expect(byId.get("f-dob")?.value).toBe("03/05/1990");
    expect(byId.get("f-ssn4")?.value).toBe("6789");
    expect(byId.get("f-ssn4")?.sensitive).toBe(true);
    expect(byId.get("f-ssn4")?.protectedLocally).toBe(true);
    expect(byId.get("f-state")?.value).toBe("CA");
  });

  it("avoids false positives on unrelated names, respects readOnly/signature, and leaves filled fields unselected", () => {
    const fields: FormField[] = [
      field({ id: "f-bank", fieldName: "bank_name", label: "Bank Name" }),
      field({ id: "f-company", fieldName: "company_name", label: "Company Name" }),
      field({ id: "f-ro", fieldName: "first_name", label: "First Name", readOnly: true }),
      field({ id: "f-sig", fieldName: "signature", label: "Signature", kind: "signature" }),
      field({ id: "f-filled", fieldName: "last_name", label: "Last Name", currentValue: "Existing" }),
    ];

    const personalOnly = matchFieldsLocally(fields, vault, ["p-personal"]);
    expect(personalOnly.find(p => p.fieldId === "f-bank")).toBeUndefined();
    expect(personalOnly.find(p => p.fieldId === "f-company")).toBeUndefined();
    expect(personalOnly.find(p => p.fieldId === "f-ro")).toBeUndefined();
    expect(personalOnly.find(p => p.fieldId === "f-sig")).toBeUndefined();
    expect(personalOnly.find(p => p.fieldId === "f-filled")?.selected).toBe(false);

    const withBiz = matchFieldsLocally(fields, vault, ["p-personal", "p-biz"]);
    expect(withBiz.find(p => p.fieldId === "f-company")?.value).toBe("Analytical Engine LLC");
  });

  it("maps state abbreviations to full option labels and synthesizes split names from full_name", () => {
    expect(matchChoiceValue("CA", [{ exportValue: "California", displayValue: "California" }])).toBe("California");
    const fullOnly: VaultData = {
      version: 1,
      profiles: [{ id: "p1", name: "Me", kind: "personal", isDefault: true, createdAt: 1, updatedAt: 1 }],
      entries: [
        { id: "e1", profileId: "p1", category: "identity", key: "full_name", label: "Full name", value: "Grace Hopper", aliases: [], sensitive: false, source: "manual", updatedAt: 1 },
      ],
    };
    const candidates = buildVaultCandidates(fullOnly, ["p1"]);
    expect(candidates.find(c => c.key === "first_name")?.value).toBe("Grace");
    expect(candidates.find(c => c.key === "last_name")?.value).toBe("Hopper");
  });
});
