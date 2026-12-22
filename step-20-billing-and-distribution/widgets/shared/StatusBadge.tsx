/** A small colored pill, shared between Task Status' report badge and any
 * future status-carrying widget. The caller supplies the label and a
 * status key (used only to pick a CSS class, never rendered as markup). */
export function StatusBadge({ status, label }: { status: string; label: string }) {
  return <span className={`badge badge-${status}`}>{label}</span>;
}
