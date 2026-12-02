# Typography — Persian font system

## 1. Font

**Vazirmatn** (SIL Open Font License 1.1), variable weight 100–900, bundled locally:

```
src/styles/fonts/Vazirmatn-Variable.woff2   (111 KB, one file, all weights)
src/styles/fonts/OFL.txt                    (licence, must ship with the font)
```

Source: `https://github.com/rastikerdar/vazirmatn` (npm `vazirmatn@33.0.3`,
`fonts/webfonts/Vazirmatn[wght].woff2`).

Declared once in `src/styles/app.css`:

```css
@font-face {
  font-family: "Vazirmatn";
  src: url("fonts/Vazirmatn-Variable.woff2") format("woff2");
  font-weight: 100 900;
  font-display: swap;
}
```

`--font: "Vazirmatn", Tahoma, "Segoe UI", "Iranian Sans", system-ui, …` — the system fonts
are fallbacks only; no second Persian family is mixed in.

### Offline / single-file build

`build.mjs` inlines every `url("…woff2")` from the stylesheet as a base64 `data:` URI, so the
standalone `dist/*.html` renders in Vazirmatn with no server and no CDN. The file grows by
about 150 KB.

### No fake assets

The repository contains the real licensed font file; nothing is renamed, subset by hand or
replaced with a different family. If the file is ever missing, the CSS falls back to Tahoma —
the app stays readable and the build stays valid.

## 2. Weights

| Token | Value | Used for |
| --- | --- | --- |
| `--weight-regular` | 400 | body, tables, inputs, help text |
| `--weight-medium` | 500 | labels, chips, secondary buttons |
| `--weight-semibold` | 600 | card titles, table headers, badges |
| `--weight-bold` | 700 | page titles, statistic values, active navigation |

Because the font is variable, these four weights share one file; no extra requests.

## 3. Scale

| Token | Size | Applied to |
| --- | --- | --- |
| `--text-xs` | 11.5px | captions, meta under a table cell, footnotes |
| `--text-sm` | 12.5px | table cells, form labels, notices |
| `--text-base` | 14px | body copy |
| `--text-md` | 15px | emphasised body, modal text |
| `--text-lg` | 17px | section headings, modal titles |
| `--text-xl` | 20px | page headings on small screens |
| `--text-2xl` | 22px | page headings |

Rules of thumb: nothing carrying student or exam information drops below 12px; table cells
were raised from 11.5px to `--text-sm`; navigation labels from 10px to 11px; the smallest
mobile bottom-bar label is 10.5px with a 48px target. Line height is `--line-base: 1.7` for
Persian text (diacritics need room) and `--line-tight: 1.45` for headings.

## 4. Persian / RTL rules

- `html lang="fa" dir="rtl"`; layout uses logical flow, no `direction` overrides in components.
- Persian digits everywhere in the UI (`util.faNum`, `formatClock`, `toPersianDigits`);
  inputs accept Persian or Latin digits and normalize on save.
- Dates: `toLocaleString('fa-IR')`; `<input type="datetime-local">` values stay ISO in the
  DOM and are displayed Persian.
- Numbers, fractions, dates and mixed Latin/Persian strings are never reversed by hand —
  bidi is left to the browser; Latin runs get `direction: ltr` only inside technical chips
  (version, codes).
- Persian punctuation (`،`, `؛`, `؟`) is used in copy and validation messages.
- CSV export keeps `\uFEFF` BOM so Excel detects UTF-8.

## 5. Performance and layout stability

- `font-display: swap` — text is visible immediately in the fallback and re-flows once
  Vazirmatn is ready (local file, so the swap window is a single frame in practice).
- One variable file instead of four static weights: one request, no FOUT chain.
- `font-weight` ranges are declared (`100 900`) so the browser never synthesises a fake bold.
- Offline: the font is part of the page (standalone) or served from the same origin (dev);
  no external request is ever made.

## 6. Extending

Add a weight or a second script by appending another `@font-face` with the same family and a
`unicode-range`; keep the licence file next to it and update this document. Do not add a
second Persian family without a design decision — the scale above is built for one.
