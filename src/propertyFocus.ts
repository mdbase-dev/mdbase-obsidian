/**
 * Focus one property in a note's Properties list, as if it had been clicked.
 * Returns false when the list doesn't show it: Source mode, properties hidden
 * in settings, or a property the note doesn't have.
 */
export function focusProperty(content: HTMLElement, key: string, focusValue: boolean): boolean {
  const wanted = key.toLowerCase();
  // A note keeps its editing and reading views side by side; only one is shown.
  const row = Array.from(content.querySelectorAll<HTMLElement>(".metadata-property[data-property-key]"))
    .find((candidate) => candidate.dataset.propertyKey?.toLowerCase() === wanted && inShownView(candidate));
  if (!row) return false;
  const container = row.closest<HTMLElement>(".metadata-container");
  if (container?.hasClass("is-collapsed")) container.querySelector<HTMLElement>(".metadata-properties-heading")?.click();
  if (!row.isShown()) return false;
  row.scrollIntoView({ block: "center" });
  // On a phone, focusing the value would raise the keyboard over the note.
  const value = focusValue
    ? row.querySelector<HTMLElement>(".metadata-property-value :is(input, textarea, [contenteditable='true'])")
    : null;
  (value ?? row).focus({ preventScroll: true });
  return true;
}

/** The rows of a collapsed Properties list are hidden, but the list itself is shown. */
function inShownView(row: HTMLElement): boolean {
  return row.closest<HTMLElement>(".metadata-container")?.isShown() ?? false;
}
