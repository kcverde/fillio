import type { VaultCategory, VaultProfileKind } from "./types";

export const profileKinds: Record<VaultProfileKind, string> = {
  personal: "Personal", business: "Business", family: "Family", custom: "Custom",
};

export const categoryLabels: Record<VaultCategory, string> = {
  identity: "Identity", contact: "Contact", address: "Address", work: "Work", ids: "IDs",
  financial: "Financial", medical: "Medical", dates: "Dates", notes: "Notes", custom: "Custom",
};

type Field = { key: string; label: string; category: VaultCategory; aliases: string[] };
const field = (key: string, label: string, category: VaultCategory, ...aliases: string[]): Field => ({ key, label, category, aliases });
const names = [
  field("first_name", "First name", "identity", "Given name"),
  field("last_name", "Last name", "identity", "Surname", "Family name"),
];
const contact = [field("email", "Email", "contact", "Email address"), field("phone", "Phone number", "contact", "Telephone")];
const address = [
  field("street_line1", "Street address", "address", "Address line 1"),
  field("street_line2", "Address line 2", "address", "Apartment", "Suite"),
  field("city", "City", "address", "Town"),
  field("state", "State or region", "address", "Province"),
  field("postal_code", "Postal code", "address", "ZIP code"),
  field("country", "Country", "address"),
];

export const templates: Record<VaultProfileKind, Field[]> = {
  personal: [...names, ...contact, ...address, field("date_of_birth", "Date of birth", "dates", "Birthday", "DOB")],
  business: [
    field("company_name", "Company name", "work", "Business name", "Organization"),
    field("job_title", "Job title", "work", "Position"),
    field("tax_id", "Tax ID", "ids", "Tax identification number"),
    ...contact, ...address,
  ],
  family: [...names, field("relationship", "Relationship", "identity"), ...contact, ...address,
    field("emergency_contact", "Emergency contact", "contact"), field("date_of_birth", "Date of birth", "dates", "Birthday", "DOB")],
  custom: [],
};
