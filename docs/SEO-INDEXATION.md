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

## What the landing repository must fix (cannot be edited from here)

The landing site is a separate repository. This repository cannot change it;
the list below is what its owner has to apply there. It is a checklist, not a
patch.

- [ ] **`robots.txt`** — `User-agent: *` / `Allow: /` plus
      `Sitemap: https://xdars.ir/sitemap.xml`. Do **not** disallow anything that
      carries a canonical or a meta description.
- [ ] **`sitemap.xml`** — one entry per public landing URL, absolute `https://`
      URLs, `<lastmod>` in W3C date form, no `exam.xdars.ir` URL in it (that host
      is noindex; listing it only spends crawl budget), and the file referenced
      from `robots.txt` and from Search Console.
- [ ] **canonical** — a self-referencing
      `<link rel="canonical" href="https://xdars.ir/…">` on every page, with the
      final trailing-slash form used consistently (`/` vs `''`), and no canonical
      pointing at `exam.xdars.ir`.
- [ ] **title and meta description** — unique per page, 50–60 characters for the
      title, 120–160 for the description, in Persian, written for a human
      deciding whether to sign up (not a keyword list).
- [ ] **Open Graph and Twitter cards** — `og:type`, `og:site_name`, `og:title`,
      `og:description`, `og:url` (matching the canonical), `og:image` (absolute
      `https://` URL, 1200×630, under ~1 MB) and `twitter:card`. Without them a
      shared link renders as a bare URL.
- [ ] **structured data** — JSON-LD in the page, not injected by a tag manager:
      `Organization` (name, url, logo, sameAs) and, for the product, either
      `SoftwareApplication` or `Product` with an `offers` block. Validate with the
      Rich Results test; an invalid block is worse than none.
- [ ] **`lang` and direction** — `<html lang="fa" dir="rtl">`, matching the
      content, so Persian results are not treated as English.
- [ ] **headings and content** — exactly one `<h1>` per page describing the
      product, real text in the HTML (not rendered only by JavaScript), and no
      "click here"-style anchor text.
- [ ] **internal links** — crawlable `<a href>` links between landing sections
      and to the sign-in/registration entry point, with descriptive anchor text.
      The call to action should point at the exam centre's sign-in URL
      (`https://exam.xdars.ir/`) as a normal link; that target is `noindex`, so
      it will not compete with the landing page in results.
- [ ] **performance and mobile** — responsive viewport meta, compressed images
      with explicit `width`/`height`, no render-blocking third-party script, and
      a Lighthouse mobile pass (Core Web Vitals feed ranking).
- [ ] **error pages and redirects** — one canonical host (`https://xdars.ir`,
      `www` 301 to it), a real 404 for unknown paths, and no redirect chains.
- [ ] **verification and monitoring** — Search Console and Bing Webmaster Tools
      verified on the landing host, sitemap submitted, and the coverage report
      checked after the first crawl.
