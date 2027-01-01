import { STYLESHEET } from '../layout.ts';
import { escapeHtml } from '../render.ts';
import type { Size } from './images.ts';

/**
 * Landing rules added to the guide's stylesheet (WP-1001 deliverable 2). The landing page ships one
 * stylesheet: the guide's rules, unchanged, then these.
 */
export const LANDING_RULES = `.landing-header { display: flex; flex-wrap: wrap; gap: 1rem; align-items: baseline; }
.landing-header .brand { font-weight: 700; margin: 0; }
.landing main { display: block; max-width: 60rem; margin: 0 auto; padding: 1.5rem; }
.landing-summary { font-size: 1.15rem; color: var(--muted); }
.landing-toc ul { list-style: none; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 0.25rem 1.5rem; }
.landing section { margin: 2.5rem 0; }
.landing figure { margin: 1.5rem 0; }
.landing figure img, .landing figure video { display: block; max-width: 100%; height: auto; border: 1px solid var(--border); border-radius: 4px; }
.landing figcaption { color: var(--muted); font-size: 0.95rem; margin-top: 0.5rem; }
.landing video:focus-visible, .landing video:focus-within { outline: 3px solid var(--focus); outline-offset: 2px; }
.clip-steps { margin: 0.5rem 0 0; }
.clip-transcript { margin: 0.5rem 0 0; }
.clip-transcript summary:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px; }
.clip .clip-poster { display: none; }
@media (prefers-reduced-motion: reduce) {
  .landing .clip video { display: none; }
  .landing .clip .clip-poster { display: block; }
}
.landing-footer { border-top: 1px solid var(--border); padding: 1rem 1.5rem; color: var(--muted); }
`;

/** The landing page's one stylesheet. */
export const LANDING_STYLESHEET = `${STYLESHEET}${LANDING_RULES}`;

export interface RenderedImage {
  kind: 'image';
  light: string;
  dark: string;
  size: Size;
  alt: string;
  caption?: string;
}

export interface RenderedClip {
  kind: 'clip';
  file: string;
  poster: string;
  /** The WebVTT caption track (WP-1006). */
  captions: string;
  size: Size;
  caption: string;
  steps: string[];
  /** The narration lines, shown as the transcript. */
  transcript: string[];
}

export interface RenderedDiagram {
  kind: 'diagram';
  file: string;
  size: Size;
  title: string;
  desc: string;
  caption?: string;
}

export type RenderedBlock =
  { kind: 'html'; html: string } | RenderedImage | RenderedClip | RenderedDiagram;

export interface LandingPageInput {
  title: string;
  summary: string;
  /** Relative href of the guide home, such as `../docs/index.html`. */
  guideHome: string;
  parts: { id: string; title: string; blocks: RenderedBlock[] }[];
}

const dims = (size: Size) => `width="${size.width}" height="${size.height}"`;

function caption(text: string | undefined): string {
  return text === undefined ? '' : `\n<figcaption>${escapeHtml(text)}</figcaption>`;
}

function renderBlock(block: RenderedBlock, lazy: boolean, clipIndex: () => number): string {
  const loading = lazy ? ' loading="lazy"' : '';
  switch (block.kind) {
    case 'html':
      return block.html;
    case 'image':
      return `<figure class="shot">
<picture>
<source srcset="assets/${escapeHtml(block.dark)}" media="(prefers-color-scheme: dark)" ${dims(block.size)}>
<img src="assets/${escapeHtml(block.light)}" alt="${escapeHtml(block.alt)}" ${dims(block.size)}${loading}>
</picture>${caption(block.caption)}
</figure>
`;
    case 'diagram':
      return `<figure class="diagram">
<img src="assets/${escapeHtml(block.file)}" alt="${escapeHtml(`${block.title}: ${block.desc}`)}" ${dims(block.size)}${loading}>${caption(block.caption)}
</figure>
`;
    case 'clip': {
      const id = `clip-${clipIndex()}-steps`;
      const file = `assets/${escapeHtml(block.file)}`;
      const poster = `assets/${escapeHtml(block.poster)}`;
      const steps = block.steps.map((step) => `<li>${escapeHtml(step)}</li>`).join('\n');
      const transcript = block.transcript.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n');
      // WP-1006 (CR-178 sections 3 and 4): sound only on an explicit play, captions on by default,
      // and the transcript under the clip; still no autoplay, no loop and no bytes before play.
      return `<figure class="clip">
<video controls playsinline preload="none" ${dims(block.size)} poster="${poster}" aria-describedby="${id}">
<source src="${file}" type="video/webm">
<track kind="captions" srclang="en" label="English" src="assets/${escapeHtml(block.captions)}" default>
<a href="${file}">Download the clip (WebM)</a>
</video>
<img class="clip-poster" src="${poster}" alt="${escapeHtml(`Still from the clip: ${block.caption}`)}" ${dims(block.size)} aria-describedby="${id}"${loading}>
<figcaption>${escapeHtml(block.caption)}</figcaption>
<ol class="clip-steps" id="${id}">
${steps}
</ol>
<details class="clip-transcript">
<summary>Transcript: ${escapeHtml(block.caption)}</summary>
${transcript}
</details>
</figure>
`;
    }
  }
}

/** The landing page: landmarks, one h1, one h2 per part and a short table of contents. */
export function landingPage(input: LandingPageInput): string {
  let clips = 0;
  const nextClip = () => {
    clips += 1;
    return clips;
  };
  const toc = input.parts
    .map((part) => `<li><a href="#${escapeHtml(part.id)}">${escapeHtml(part.title)}</a></li>`)
    .join('\n');
  const sections = input.parts
    .map((part, index) => {
      const body = part.blocks.map((block) => renderBlock(block, index > 0, nextClip)).join('');
      return `<section aria-labelledby="${escapeHtml(part.id)}">
<h2 id="${escapeHtml(part.id)}">${escapeHtml(part.title)}</h2>
${body}</section>`;
    })
    .join('\n');
  const title = escapeHtml(input.title);
  const guide = escapeHtml(input.guideHome);
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${escapeHtml(input.summary)}">
<link rel="stylesheet" href="styles.css">
</head>
<body class="landing">
<a class="skip-link" href="#main">Skip to content</a>
<header class="site-header landing-header">
<p class="brand">${title}</p>
<a href="${guide}">User guide</a>
</header>
<main id="main" tabindex="-1">
<h1>${title}</h1>
<p class="landing-summary">${escapeHtml(input.summary)}</p>
<nav class="landing-toc" aria-label="On this page">
<ul>
${toc}
</ul>
</nav>
${sections}
</main>
<footer class="landing-footer">
<p>${title}. Read the <a href="${guide}">user guide</a> to learn more.</p>
</footer>
</body>
</html>
`;
}
