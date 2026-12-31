/** Status chip: text label plus a decorative glyph, so tone is never conveyed by colour alone (WCAG 1.4.1). */
export type StatusTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

const objectCreate = Object.create;
const objectFreeze = Object.freeze;
const objectHasOwn = Object.hasOwn;

const GLYPHS: Readonly<Record<StatusTone, string>> = (() => {
  const map = objectCreate(null) as Record<StatusTone, string>;
  map.neutral = '•';
  map.info = 'i';
  map.success = '✓';
  map.warning = '!';
  map.danger = '×';
  return objectFreeze(map);
})();

export function StatusBadge({ tone, label }: { readonly tone: StatusTone; readonly label: string }) {
  const safeTone: StatusTone = typeof tone === 'string' && objectHasOwn(GLYPHS, tone) ? tone : 'neutral';
  return <span className={`status-badge tone-${safeTone}`}><span className="status-glyph" aria-hidden="true">{GLYPHS[safeTone]}</span>{label}</span>;
}
