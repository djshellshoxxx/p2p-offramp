# Design system: tokens, components, controls and accessibility

Status: draft, 2026-12-16. Applies to `apps/web` (static client and localnet UI).

## Tokens

- Source: [`apps/web/src/ui/design/tokens.json`](../../apps/web/src/ui/design/tokens.json), DTCG-style
  (`$value`, `$type`). Not validated against the published DTCG schema.
- Generated: `apps/web/src/ui/design/tokens.css` (CSS custom properties on `:root`, durations zeroed under
  `prefers-reduced-motion`). Regenerate with `node apps/web/scripts/design-tokens.mjs`; `--check` fails on drift.
- `main.tsx` imports `tokens.css` before `app.css` (the artifact policy forbids CSS `@import` and `url()`).
- The generator refuses unsafe names and values (`url(`, `@`, `;`, braces) so a token cannot inject CSS.
- Tests (`apps/web/test/design-tokens.test.mjs`): drift, unsafe-value refusal, WCAG 2.2 AA text contrast ≥ 4.5:1 for
  every text/background pair in use, non-text contrast ≥ 3:1 for borders, focus ring and status borders, distinct status
  hues, 4 px spacing grid, 44 px minimum target, 16 px body text.

| Group | Tokens | Notes |
|---|---|---|
| Text | `color-text-default/muted/inverse/link` | muted ≥ 4.5:1 on page, surface and sunken |
| Background | `page`, `surface`, `sunken`, `selected` | |
| Action | `primary`, `primary-hover`, `secondary-hover`, `danger`, `danger-hover` | inverse text ≥ 4.5:1 |
| Focus | `color-focus-ring` | 3 px outline, 4 px offset, ≥ 3:1 against page and surface |
| Status | `neutral`, `info`, `success`, `warning`, `danger` × `surface/border/text` | always paired with text and a glyph |
| Type | `font-size-body` 1rem, `small`, `caption`, `lead`, `title`, `amount`; line height 1.6 | amounts use tabular numerals |
| Space | `space-1`…`space-7` (4 px grid) | |
| Size | `target-min` 44 px, `content-max` 64rem, `prose-max` 70ch | |
| Elevation, motion | `flat/raised/overlay`; `fast` 120 ms, `base` 200 ms | motion removed under reduced motion |

Legacy aliases (`--surface`, `--text`, `--muted`, `--line`, `--accent`, `--warning`) remain for the localnet stylesheet.

## Components

| Component | File | Contract |
|---|---|---|
| `StatusBadge` | `ui/design/StatusBadge.tsx` | `tone` + `label`; decorative glyph is `aria-hidden`; colour never carries meaning alone |
| `TradeStatusCard` | `ui/trade/TradeStatusCard.tsx` | Input is `deriveTradeStatus()` output only. Renders status, evidence, next step, buyer payment guidance, progress (`<ol>`, one `aria-current="step"`; the pay step is never "done"), release requirements. Props `headingLevel`, `contextLabelId`. No controls. |
| `TradeSummary` | `ui/trade/TradeSummary.tsx` | Plain-language rows over exact terms; effective price via `effectiveRate()`; invalid values show the fixed invalid notice, never the raw value |
| `TradeGuide` | `ui/guide/TradeGuide.tsx` | Five steps, escrow does/does not, safety checklist. Teaching only. |
| Copy maps | `ui/trade/trade-status-copy.ts` | Exhaustive `Record`s from domain enums to catalog keys: a new domain value is a compile error |

## Controls

| Type | Class | Use |
|---|---|---|
| Primary | `button.primary` / `.button-primary` | The one forward action per view (for example *Unlock existing profile*) |
| Secondary | default `button` / `a.button-secondary` | Alternatives and cancel |
| Tertiary | `.button-tertiary` | Low-emphasis navigation inside a panel |
| Destructive | `.button-danger` | Irreversible or data-removing actions; never the default focus in a confirmation |

Rules: visible text label on every action (no icon-only money actions); minimum 44 px target; labels stay visible (no
placeholder-only fields); no sliders or steppers for money amounts; acknowledgement checkboxes start unchecked;
disabled actions explain why nearby.

## Accessibility requirements (WCAG 2.2 AA)

| Criterion | How it is met | Verified by |
|---|---|---|
| 1.4.1 Use of colour | Status badges and steps carry text and a glyph | `trade-ux.render.test.mjs` |
| 1.4.3 / 1.4.11 Contrast | Token pairs computed | `design-tokens.test.mjs` |
| 1.4.10 Reflow | Single-column grids, `overflow-wrap: anywhere` for addresses and amounts; requirement rows wrap the badge above the text | 390 px screenshots (manual review) |
| 2.4.7 / 2.4.11 Focus | `:focus-visible` ring token | CSS only; no automated browser check in this branch |
| 2.5.8 Target size | `size-target-min` 44 px | `design-tokens.test.mjs` |
| 3.3.4 Error prevention (financial) | Exact terms review before any acceptance; acceptance needs both signatures | Existing negotiation tests |
| 4.1.3 Status messages | The status badge sits in a `role="status"` region, so a changed label is announced once | `trade-ux.render.test.mjs` (markup only) |
| 1.3.1 / 2.4.6 Headings | `TradeStatusCard` takes `headingLevel` (3 or 4); localnet passes 4 under the trade's h3; each card's region name includes its trade heading | `trade-ux.render.test.mjs` |
| Forced colours / reduced motion | `@media (forced-colors: active)` and `(prefers-reduced-motion: reduce)` rules | CSS only |

No automated axe or screen-reader run was made in this branch.
