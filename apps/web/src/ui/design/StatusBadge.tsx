/** Status chip: text label plus a decorative glyph, so tone is never conveyed by colour alone (WCAG 1.4.1). */
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';
const GLYPHS: Readonly<Record<StatusTone, string>> = Object.freeze({ neutral: '•', info: 'i', success: '✓', warning: '!', danger: '×' });

export function StatusBadge({ tone, label }: { readonly tone: StatusTone; readonly label: string }) {
  return <span className={`status-badge tone-${tone}`}><span className="status-glyph" aria-hidden="true">{GLYPHS[tone]}</span>{label}</span>;
}
