import { Icon } from "../icons";

export function FormSuggestion({ fieldCount, printed = false, onAutoFill, onDismiss }: {
  fieldCount: number;
  printed?: boolean;
  onAutoFill: () => void;
  onDismiss: () => void;
}) {
  return (
    <section className="folio-form-suggestion" aria-label="Form detected">
      <Icon name="form" size={16} />
      <span>{printed ? "Printed form detected" : "Form detected"} · {fieldCount} {fieldCount === 1 ? "field" : "fields"}</span>
      <button type="button" className="btn primary" onClick={onAutoFill}>Auto-fill</button>
      <button type="button" className="pill-btn" aria-label="Dismiss form suggestion" onClick={onDismiss}>
        <Icon name="close" size={14} />
      </button>
    </section>
  );
}
