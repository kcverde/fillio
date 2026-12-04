export type FormFieldKind = "text" | "checkbox" | "radio" | "choice" | "signature";

export interface RadioOption {
  widgetId: string;
  buttonValue: string;
  label: string;
  rect: number[];
  page: number;
}

export interface ChoiceOption {
  exportValue: string;
  displayValue: string;
}

export interface FormField {
  id: string;
  widgetId: string;
  widgetIds: string[];
  fieldName: string;
  kind: FormFieldKind;
  source?: "acroform" | "printed";
  page: number;
  rect: number[];
  label: string;
  alternativeText: string;
  nearbyText: string;
  sectionHeading: string;
  readOnly: boolean;
  required: boolean;
  maxLen?: number;
  multiLine?: boolean;
  comb?: boolean;
  password?: boolean;
  exportValue?: string;
  options?: ChoiceOption[];
  multiSelect?: boolean;
  combo?: boolean;
  radioOptions?: RadioOption[];
  currentValue: string | boolean | string[];
}

export type TransformName =
  | "uppercase"
  | "lowercase"
  | "date_mmddyyyy"
  | "date_ddmmyyyy"
  | "date_iso"
  | "phone_digits"
  | "phone_us"
  | "ssn_dashed"
  | "ssn_last4"
  | "split_first"
  | "split_last";

export type FillSource = "local" | "ai" | "manual";
export type FillConfidence = "high" | "medium" | "low";

export interface ProposedFill {
  fieldId: string;
  value: string | boolean | string[];
  source: FillSource;
  confidence: FillConfidence;
  vaultEntryId?: string;
  vaultLabel?: string;
  sensitive?: boolean;
  protectedLocally: boolean;
  transform?: TransformName;
  reason?: string;
  selected: boolean;
}

export interface FillSnapshotEntry {
  widgetId: string;
  hadPrior: boolean;
  priorValue: unknown;
  domKind: FormFieldKind;
  initialPdfValue: string | boolean | string[];
}

export interface FillUndoSnapshot {
  appliedAt: number;
  fieldCount: number;
  entries: FillSnapshotEntry[];
  printedMarkIds?: string[];
}
