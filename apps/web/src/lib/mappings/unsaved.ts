// Unsaved-change guard for the mapping studio (WP-835 deliverable 2): which link clicks would
// leave the page and lose the draft. The tabs share one draft, so switching them loses nothing.

export const UNSAVED_PROMPT = 'The mapping has unsaved changes. Leave and lose them?';

export interface ClickLike {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}
export interface LinkLike {
  href: string;
  target: string;
  download: boolean;
}

/**
 * True when a click on `link` replaces the current page. Clicks that open a new tab or window,
 * downloads, links within the page (`#…`) and script links leave the draft where it is.
 */
export function leavesPage(click: ClickLike, link: LinkLike, here: string): boolean {
  if (click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) {
    return false;
  }
  if (link.download || (link.target !== '' && link.target !== '_self')) return false;
  if (link.href === '' || !URL.canParse(link.href, here)) return false;
  const to = new URL(link.href, here);
  if (to.protocol !== 'http:' && to.protocol !== 'https:') return false;
  const from = new URL(here);
  return !(to.origin === from.origin && to.pathname === from.pathname && to.search === from.search);
}
