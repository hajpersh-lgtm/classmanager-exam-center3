# Xdars design system

The interface is one product, not a set of screens: every page is composed from
the tokens and shared components in `src/styles/app.css`, so a change to the
system reaches the teacher workspace, the student portal, the games and the
admin screens together.

## Brand assets

- `src/assets/xdars-icon.png` — the official attached brand icon (master file).
- `src/assets/xdars-icon-192.png` — the same artwork scaled down for on-screen use.
- `src/assets/xdars-icon-64.png` — favicon.
- `src/ui/brand.js` — the 192 px icon embedded as a data URI so the standalone
  single-file build carries the official mark without a network request.

Use the official mark only. Never redraw, recolour, crop or replace it. Render it
with `CM.dom.logo(className, size)`; the light-surface class is `brand-logo`, the
student header uses `student-logo`.

## Colour

| Token | Use |
| --- | --- |
| `--brand-600` / `--brand-700` | primary actions, active navigation, links |
| `--brand-50` / `--brand-100` | soft fills, icon chips, secondary buttons |
| `--brand-900` | sidebar and toast surface |
| `--pink-500` | accents, chart ends, focus gradient |
| `--grad-brand` | the one strong gradient: hero focus, primary CTA glow, bars |
| `--bg` / `--surface` | page and card backgrounds |
| `--ink` / `--ink-2` / `--muted` | primary, secondary and meta text |
| `--line` / `--line-strong` | borders and dividers |
| `--green` / `--orange` / `--red` (+`-soft`) | success, warning, danger |

Legacy names (`--blue`, `--navy`, `--violet`, …) are aliases of the brand scale,
so older screens stay on-brand without being rewritten. Add new work with the
`--brand-*` names.

## Type and spacing

Vazirmatn (bundled, offline-capable) at 400–700. Base 14.5 px, line height 1.7;
page titles 23 px, card titles 14.5 px, meta 10.5–11.5 px. Spacing follows
4 / 8 / 12 / 16 / 24 / 32 px. Radii: 18 px cards, 12 px controls, 9 px chips.
Shadows stay soft (`--shadow-sm`, `--shadow`); the heavy `--shadow-lg` is only
for overlays.

## Components

All helpers live in `src/ui/dom.js`:

- `pageHead(title, subtitle, actions)` — every screen opens with one.
- `card` + `card-head` — the default surface; `hero` for the dashboard welcome.
- `button(label, { variant, icon, small })` — `primary`, `secondary`, `ghost`,
  `success`, `danger`; `iconButton` for toolbar actions.
- `field` / `input` / `select` / `textarea` / `passwordToggle` — forms.
- `dataTable` + `table-wrap` — tables scroll horizontally on small screens.
- `badge(text, tone)`, `notice(text, tone)`, `emptyState`, `toast`, `modal`,
  `confirmDialog`, `pager`, `statCard`, `progress`, `skeleton`, `loading`.

States: `loading` shows a spinner, `.skeleton` a shimmer placeholder, and empty
lists always explain what will appear there and how to create it.

## Layout

- Desktop: sticky right sidebar (268 px, collapsible to 80 px), sticky topbar,
  content max-width 1440 px.
- Tablet (768–1023 px): narrower sidebar, two-column stat grids.
- Phone (≤767 px): sidebar becomes a drawer, a bottom bar keeps the four
  most-used destinations plus «بیشتر»; every control keeps a 44 px touch target.
- Motion is short (≤0.24 s) and fully disabled under
  `prefers-reduced-motion: reduce`.
- `@media print` drops navigation and actions so reports and result sheets print
  cleanly.

## Adding a screen

1. Start with `D.pageHead` and real data from `CM.Service` / the API.
2. Compose `card`, `dataTable`, `emptyState` and `notice` instead of new styles.
3. If a new pattern is genuinely needed, add a token-based rule to
   `app.css` and document it here — never a one-off colour or radius.
