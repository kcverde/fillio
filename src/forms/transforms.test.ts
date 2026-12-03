import { describe, expect, it } from "vitest";
import { applyTransform, clampToField, inferTransformForField, parseDateParts } from "./transforms";
import type { FormField } from "./types";

const sampleField = (over: Partial<FormField> = {}): FormField => ({
  id: "1R",
  widgetId: "1R",
  widgetIds: ["1R"],
  fieldName: "field_1",
  kind: "text",
  page: 1,
  rect: [0, 0, 100, 20],
  label: "Field",
  alternativeText: "",
  nearbyText: "",
  sectionHeading: "",
  readOnly: false,
  required: false,
  currentValue: "",
  ...over,
});

describe("forms/transforms", () => {
  it("parses ISO, US, European dotted, and named-month dates and rejects invalid calendar dates", () => {
    expect(parseDateParts("1990-03-05")).toEqual({ year: 1990, month: 3, day: 5 });
    expect(parseDateParts("03/05/1990")).toEqual({ year: 1990, month: 3, day: 5 });
    expect(parseDateParts("25/03/1990")).toEqual({ year: 1990, month: 3, day: 25 });
    expect(parseDateParts("05.03.1990")).toEqual({ year: 1990, month: 3, day: 5 });
    expect(parseDateParts("March 5, 1990")).toEqual({ year: 1990, month: 3, day: 5 });
    expect(parseDateParts("5 Mar 1990")).toEqual({ year: 1990, month: 3, day: 5 });
    expect(parseDateParts("2025-02-30")).toBeNull();
  });

  it("applies date, phone, SSN, case, and name-splitting transforms", () => {
    expect(applyTransform("1990-03-05", "date_mmddyyyy")).toBe("03/05/1990");
    expect(applyTransform("1990-03-05", "date_ddmmyyyy")).toBe("05/03/1990");
    expect(applyTransform("March 5, 1990", "date_iso")).toBe("1990-03-05");
    expect(applyTransform("+1 (415) 555-0199", "phone_digits")).toBe("14155550199");
    expect(applyTransform("1-415-555-0199", "phone_us")).toBe("(415) 555-0199");
    expect(applyTransform("123456789", "ssn_dashed")).toBe("123-45-6789");
    expect(applyTransform("123-45-6789", "ssn_last4")).toBe("6789");
    expect(applyTransform("Ada Byron Lovelace", "split_first")).toBe("Ada");
    expect(applyTransform("Ada Byron Lovelace", "split_last")).toBe("Lovelace");
    expect(applyTransform("ca", "uppercase")).toBe("CA");
    expect(applyTransform("USER@EXAMPLE.COM", "lowercase")).toBe("user@example.com");
  });

  it("infers field transforms from label hints and enforces maxLen/comb clamping", () => {
    expect(inferTransformForField(sampleField({ label: "Date of birth (MM/DD/YYYY)" }), "date_of_birth")).toBe("date_mmddyyyy");
    expect(inferTransformForField(sampleField({ label: "Birth date (DD/MM/YYYY)" }), "date_of_birth")).toBe("date_ddmmyyyy");
    expect(inferTransformForField(sampleField({ label: "SSN last 4 digits", maxLen: 4 }), "ssn")).toBe("ssn_last4");
    expect(inferTransformForField(sampleField({ label: "Phone", comb: true, maxLen: 10 }), "phone")).toBe("phone_digits");
    expect(inferTransformForField(sampleField({ label: "Name (ALL CAPS)" }), "full_name")).toBe("uppercase");

    expect(clampToField("123 456 7890", sampleField({ comb: true, maxLen: 9 }))).toBe("123456789");
    expect(clampToField("California", sampleField({ maxLen: 2 }))).toBe("Ca");
  });
});
