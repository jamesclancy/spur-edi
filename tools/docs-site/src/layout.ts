import type { Nav } from './nav.ts';
import { escapeHtml, outputPath } from './render.ts';

/** The site's one stylesheet: system fonts only, light and dark from `prefers-color-scheme`. */
export const STYLESHEET = `:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1a1a1a;
  --muted: #4a4a4a;
  --link: #0b57d0;
  --border: #d0d0d0;
  --code-bg: #f3f3f3;
  --focus: #b3261e;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #121212;
    --fg: #ececec;
    --muted: #c4c4c4;
    --link: #8ab4f8;
    --border: #444444;
    --code-bg: #1f1f1f;
    --focus: #f2b8b5;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  line-height: 1.6;
}
a { color: var(--link); }
a:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.skip-link { position: absolute; left: -9999px; top: 0; padding: 0.5rem 1rem; background: var(--bg); }
.skip-link:focus { left: 1rem; }
.site-header { border-bottom: 1px solid var(--border); padding: 0.75rem 1.5rem; }
.site-header a { font-weight: 600; text-decoration: none; }
.layout { display: flex; flex-wrap: wrap; gap: 2rem; padding: 1.5rem; max-width: 72rem; margin: 0 auto; }
.site-nav { flex: 0 0 16rem; font-size: 0.95rem; }
.site-nav h2 { font-size: 0.95rem; margin: 1rem 0 0.25rem; color: var(--muted); }
.site-nav ul { list-style: none; margin: 0; padding: 0; }
.site-nav li { margin: 0.2rem 0; }
.site-nav a[aria-current="page"] { font-weight: 700; color: var(--fg); }
main { flex: 1 1 32rem; min-width: 0; }
pre, code { font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace; font-size: 0.9em; }
pre { background: var(--code-bg); padding: 0.75rem 1rem; overflow-x: auto; border-radius: 4px; }
:not(pre) > code { background: var(--code-bg); padding: 0.1em 0.3em; border-radius: 3px; }
table { border-collapse: collapse; margin: 1rem 0; display: block; overflow-x: auto; }
th, td { border: 1px solid var(--border); padding: 0.4rem 0.6rem; text-align: left; vertical-align: top; }
blockquote { margin: 1rem 0; padding-left: 1rem; border-left: 4px solid var(--border); color: var(--muted); }
`;

/** `../` once per directory level of `output`, so links work wherever the site is served. */
export function rootPrefix(output: string): string {
  return '../'.repeat(output.split('/').length - 1);
}

interface LayoutInput {
  nav: Nav;
  titles: ReadonlyMap<string, string>;
  source: string;
  title: string;
  body: string;
}

function navLink(prefix: string, current: string, page: string, titles: LayoutInput['titles']) {
  const label = escapeHtml(titles.get(page) ?? page);
  const currentAttr = page === current ? ' aria-current="page"' : '';
  return `<li><a href="${escapeHtml(prefix + outputPath(page))}"${currentAttr}>${label}</a></li>`;
}

/**
 * Wraps a rendered page body in the site layout. The navigation lists only pages in `titles`, the
 * published ones; a section with none is left out (WP-901b).
 */
export function layoutPage(input: LayoutInput): string {
  const { nav, titles, source, title, body } = input;
  const prefix = rootPrefix(outputPath(source));
  const siteTitle = escapeHtml(nav.title);
  const sections = nav.sections
    .map((section) => ({ ...section, pages: section.pages.filter((page) => titles.has(page)) }))
    .filter((section) => section.pages.length > 0)
    .map((section, index) => {
      const id = `nav-section-${index + 1}`;
      const items = section.pages.map((page) => navLink(prefix, source, page, titles)).join('\n');
      return `<h2 id="${id}">${escapeHtml(section.title)}</h2>\n<ul aria-labelledby="${id}">\n${items}\n</ul>`;
    })
    .join('\n');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} - ${siteTitle}</title>
<link rel="stylesheet" href="${prefix}styles.css">
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header class="site-header">
<a href="${escapeHtml(prefix + outputPath(nav.home))}">${siteTitle}</a>
</header>
<div class="layout">
<nav class="site-nav" aria-label="Guide">
<ul>
${navLink(prefix, source, nav.home, titles)}
</ul>
${sections}
</nav>
<main id="main" tabindex="-1">
${body}</main>
</div>
</body>
</html>
`;
}
