# Responsive design — navigation, layout, tables

Goal: **every module reachable on every supported width**, with no feature removed because
the screen is small.

## 1. Breakpoints

| Range | Name | Navigation | Layout |
| --- | --- | --- | --- |
| ≥ 1440 | Large desktop | Sidebar 262px (collapsible to 78px), labels + groups | Full grid, `max-width: 1420px` |
| 1024–1439 | Desktop | Same sidebar | Full grid |
| 768–1023 | Tablet | **Medium sidebar 214px**, all groups, 40–44px targets | 2-column stats, tighter padding, stacked builder/runner |
| ≤ 767 | Phone | **Bottom bar (4 + «بیشتر») + full drawer** | Single column, 84px bottom padding for the bar |

CSS lives in `src/styles/app.css`; the tokens (`--sidebar-w`, `--space-*`, `--text-*`) are the
only place sizes are defined.

## 2. Desktop

- Sidebar with grouped navigation (`فضای کاری`, `آزمون و بانک سؤال`, `اجرا و سنجش`, `سیستم`).
- Active item marked with `aria-current="page"` and a filled background.
- Collapse toggle in the topbar (≥1024px) stores the choice in `localStorage`; collapsed mode
  keeps icons and tooltips (`aria-label`) and hides labels.

## 3. Tablet (768–1023)

Not an oversized phone: the sidebar stays, but narrower, with smaller brand, tighter rows and
two-column statistic cards. Tables scroll horizontally inside their container; forms collapse
to one column at ≤900px where the field grid would otherwise squeeze.

## 4. Phone (≤767)

Two complementary mechanisms:

1. **Bottom bar** — `داشبورد`, `آزمونها`, `تخصیص آزمون`, `نتایج و تصحیح`, `بیشتر`.
2. **Drawer** — opened by the topbar menu button or «بیشتر»; contains **all ten modules** plus
   the student panel, grouped exactly like the desktop sidebar.

Behaviour:

- Opening the drawer does not re-render the page, so unsaved form state is preserved.
- Selecting an item navigates and closes the drawer; focus returns to the trigger.
- `Escape` closes it; `Tab`/`Shift+Tab` cycle inside the dialog; `aria-modal`,
  `aria-expanded` and `aria-controls` are maintained; body scroll is locked while open.
- When the current route is not in the bottom bar, «بیشتر» is marked as the active item.
- Every target is at least 44×44px; the bar respects `env(safe-area-inset-bottom)`.
- Content padding-bottom (84px + safe area) keeps the bar from covering buttons.

## 5. Tables

- Wrapped in `.table-wrap` with `overflow-x: auto` and momentum scrolling.
- Minimum width 620px: columns never collapse into unreadable slivers, and nothing is
  silently hidden.
- Row actions stay inside the row (icon buttons with `aria-label`).
- Compact variant (`compact`) is used inside modals.

## 6. Forms, modals, runner

- `.form-grid` / `.form-grid-3` become single column ≤900px; inputs are full width.
- Modals become bottom sheets ≤640px, scroll inside `.modal-body`, keep the footer visible.
- Runner becomes one column ≤1100px, question palette wraps to 6 per row ≤480px.

## 7. QA matrix (executed where possible)

| Width | Chrome | Modules reachable | Overflow |
| --- | --- | --- | --- |
| 390×844 (mobile) | drawer + bottom bar | all 10 verified via drawer click/route | 0 px |
| 768×1024 (tablet) | sidebar 214px | all (sidebar) | 0 px |
| 1280×800 (desktop) | sidebar 262px + collapse | all | 0 px |

Verified in this upgrade: mobile drawer opens, lists all ten destinations, navigates to
`#/bank`, closes, marks «بیشتر» active, `scrollWidth − clientWidth = 0`; every route rendered
its own heading with no error notice; tablet shows the 214px sidebar; desktop hides the mobile
controls and collapses to 78px. 320/360/430/1920 widths use the same rules and are listed in
`docs/TEST-REPORT.md` as not individually captured.

## 8. Known limits

- No swipe gesture to open the drawer (deliberate: it conflicts with table scrolling).
- Drawer is a simple focus-trapped dialog, not a `<dialog>` element, for older browser support.
- Very long workspace names truncate in the topbar chip (full name in the drawer/settings).
