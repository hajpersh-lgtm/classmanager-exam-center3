# SEO and indexation: exam centre vs. landing site

Two different products share the `xdars.ir` name and they must be treated in
opposite ways by search engines:

| Host | What it is | Indexation |
| --- | --- | --- |
| `exam.xdars.ir` (this repository) | authenticated application: sign-in, teacher/student/admin dashboards, exam attempts, private data | **not indexed at all** |
| `xdars.ir` (separate landing repository) | public marketing/landing page | indexed, with its own canonical, description, Open Graph, structured data and sitemap |

The exam centre must stay out of search results and must not publish a
sitemap. Crawling is allowed only so search engines can fetch the
`X-Robots-Tag: noindex, nofollow` header and the page-level robots meta tag.
Blocking the host in `robots.txt` would prevent Google from reading those
directives and could leave a previously indexed URL listed. `/c/<slug>`
(creator profiles) and `/reset` are also application routes and remain noindex.

## Where the rule lives

The application is served by four different things, so the same verdict is
stated in four places. They must agree; `tests/seo-indexation.test.js` fails if
one of them drifts.

| Place | What it does | File |
| --- | --- | --- |
| rules file (checked in) | `User-agent: *` / `Allow: /` so crawlers can read noindex headers | `deploy/robots.txt` |
| production build | copies the rules file into `public/robots.txt`, which nginx serves through its `try_files` fallback | `tools/build-frontend.mjs` |
| nginx image | `add_header X-Robots-Tag "noindex, nofollow" always;` (server level, repeated in `/api/` because `add_header` there disables inheritance) and `location = /sitemap.xml { return 404; }` | `deploy/nginx.conf` |
| cPanel / LiteSpeed (Passenger) | the in-process static layer generates `/robots.txt` from `ROBOTS_TXT`, answers `/sitemap.xml` with 404, and sends `X-Robots-Tag` with every page response | `backend/src/common/static-frontend.ts` |
| API process | `X-Robots-Tag: noindex, nofollow` on every route it answers, including `/health` | `backend/src/main.ts` |
| sandbox preview | serves `deploy/robots.txt` at `/robots.txt` and sends the same header, so a local check matches production | `tools/dev-server.mjs` |
| the page itself | `<meta name="robots" content="noindex, nofollow">` for a host that sends neither header nor rules file | `index.html` |

`X-Robots-Tag` is what keeps a fetched URL out of search results. The
`robots.txt` file deliberately allows crawling so Google can read that header
on every page and API response. A `Disallow` rule here would hide the noindex
signal from Google and could leave an older listing in place.

## Verifying

```sh
# the rules file is plain text, not the SPA page
curl -sS -D - https://exam.xdars.ir/robots.txt
# HTTP/1.1 200
# Content-Type: text/plain            (the in-process layer adds "; charset=utf-8")
# X-Robots-Tag: noindex, nofollow
# User-agent: *
# Allow: /

# crawling is allowed so Google can read the noindex response header
curl -sS https://exam.xdars.ir/robots.txt
# User-agent: *
# Allow: /

# every page is marked noindex
curl -sS -D - -o /dev/null https://exam.xdars.ir/
# X-Robots-Tag: noindex, nofollow

# there is no sitemap, and it is not a 200 HTML soft 404
curl -sS -o /dev/null -w '%{http_code}\n' https://exam.xdars.ir/sitemap.xml
# 404
```

In the sandbox the same three checks work against the preview server
(`http://localhost:3000`). An API-only origin (the `api` service, or the API
subdomain of a two-origin deployment) serves no page tree, so `/robots.txt`
there is a 404 — but every response it does send, including `/health`, carries
`X-Robots-Tag: noindex, nofollow`.

If a search engine has already listed a page, it must fetch the URL again to
read `noindex`. The open crawl rule and response headers make that possible.
After the next crawl, Google can remove the URL from results. A temporary
Search Console removal request can hide an urgent listing sooner, but it does
not replace the permanent noindex signal.

## Landing audit against the published pages (2026-12-31)

The landing site is a separate repository. This repository cannot change it, so
the audit below records what the published pages already satisfy and what is
still open for that repository's owner. Evidence is the HTML served by
`https://xdars.ir/` on 2026-12-31 — read through an HTTP proxy, because the
sandbox cannot open a TCP connection to that host. Nothing here is inferred
from the landing source, which this repository does not contain. The home
page's raw HTML exceeded the proxy's size limit, so its body was read from the
rendered DOM; the two product pages were read as raw HTML.

| Check | Status | Evidence |
| --- | --- | --- |
| `robots.txt` | done | `User-agent: *` / `Allow: /` / `Sitemap: https://xdars.ir/sitemap.xml` |
| `sitemap.xml` | done | three URLs — `/`, `/markaz-azmoon/`, `/modiriat-class/` — absolute `https://`, `lastmod` 2026-12-26, no `exam.xdars.ir` entry |
| canonical | done | self-referencing and unique on all three pages (`https://xdars.ir/`, `…/markaz-azmoon/`, `…/modiriat-class/`) |
| `robots` meta | done | `index,follow` on all three public pages |
| title / description | done | unique per page: 45 (home), 51 (`modiriat-class`), 55 (`markaz-azmoon`) characters for the titles; 155, 157 and 144 for the descriptions |
| Open Graph / Twitter | partial | complete on `/markaz-azmoon/`, but `og:image` is `https://xdars.ir/og-image.jpg` at 1376×768 (1.79:1) instead of the 1200×630 (1.91:1) crop platforms expect |
| structured data | partial | one `@graph` holding `Organization`, `WebSite`, `WebPage`, `BreadcrumbList` (خانه → مرکز آزمون آنلاین) and `SoftwareApplication`; `Organization` has no `logo`, and `SoftwareApplication` has no `offers` or `aggregateRating`, so it is not eligible for the software-app rich result until real price/rating facts exist |
| `lang` / direction | done | `<html lang="fa" dir="rtl">` |
| headings | done | one `<h1>` on `/markaz-azmoon/` and `/modiriat-class/` in the raw HTML and one on `/` in the rendered DOM; `/markaz-azmoon/` adds eight `<h2>` and eight `<h3>` in a logical order |
| real text in HTML | done | `/markaz-azmoon/` arrives fully rendered: 25.9 KB of HTML carrying the whole article |
| internal links | done | landing → `/markaz-azmoon/` («معرفی امکانات») and `/modiriat-class/`; `/markaz-azmoon/` → home (×6), `/modiriat-class/` (×4), `exam.xdars.ir` (×5), `/#contact` (×2); the header nav repeats all three pages |
| images and alt text | n/a on the audited page | `/markaz-azmoon/` carries no `<img>`: its hero visual is CSS/SVG decoration, so there is no alt text to audit — and no surface for image search. The home page's images were not audited |
| performance / mobile | **not verified** | no Lighthouse or PageSpeed data: the public API answered 429 (quota) and the host is unreachable from the sandbox. The page loads one preloaded woff2, 25.9 KB of HTML and a 53 KB share image, which is a light payload, but that is not a measurement |
| error pages / redirects | **not verified** | `www` → apex and the 404 behaviour were not tested |
| Search Console data | **not available** | no API access and no export was supplied, so impressions, CTR and average position are unknown; the only Search Console facts available are the owner's live-test result for `/markaz-azmoon/` (fetch OK, crawl allowed, breadcrumb valid) and `noindex` on `exam.xdars.ir` |

## Search target per page (so the three pages do not compete)

| Page | Owns | Should not repeat as its primary promise |
| --- | --- | --- |
| `https://xdars.ir/` | brand and the product suite: «ایکس‌درس»، «ابزارهای مدیریت کلاس و آزمون» | «آزمون آنلاین»، «مدیریت کلاس» |
| `https://xdars.ir/markaz-azmoon/` | «مرکز آزمون آنلاین»، «طراحی آزمون آنلاین»، «برگزاری آزمون آنلاین»، «تصحیح پاسخ‌ها» | «مدیریت کلاس» |
| `https://xdars.ir/modiriat-class/` | «مدیریت کلاس»، «مدیریت هوشمند کلاس» | «آزمون آنلاین» |

One overlap survives in the published pages: the home `<title>`
(«ایکس‌درس | Xdars — مدیریت کلاس و آزمون آنلاین») promises both product
phrases at once, so it competes with both product pages for them. Rewording it
around the brand and the suite, leaving each product phrase to the page that
owns it, is a landing-repository change.

## Still open on the landing repository

- [ ] `og:image` at 1200×630.
- [ ] `Organization.logo`, and `offers`/`aggregateRating` on
      `SoftwareApplication` — only with facts the owner can state publicly.
- [ ] home `<title>`/`<h1>` narrowed to the suite (see the table above).
- [ ] the largest content gap: `/markaz-azmoon/` describes designing, running
      and reviewing an exam but never names the **question bank**
      («بانک سؤال»), **assigning an exam to students** («تخصیص») or
      **auto-grading** («تصحیح خودکار») — three capabilities this repository
      implements (`src/core/service.js`, `src/core/schema.js`,
      `backend/src/modules/attempts/`). A short section on them, in the same
      voice as the rest of the page, would cover searches the page currently
      cannot match.
- [ ] a real mobile Lighthouse/PageSpeed run, plus a check of `www` and the 404.
- [ ] a Search Console export (impressions, CTR, position) for the next audit;
      nothing in this repository can read it.
