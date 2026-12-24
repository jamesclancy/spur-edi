'use client';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';

/**
 * Monaco's dark theme with comments raised to WCAG 2.2 AA contrast (REQ-WEB-007). The Gate G5
 * audit (WP-512 AC8) found vs-dark's comment green below 4.5:1 in the mapping studio; #8FBF7F is
 * 7.9:1 on the editor background #1E1E1E.
 */
export const SPUR_DARK_THEME = 'spur-dark';

let defined = false;

/** The theme name for the console theme, defining the dark one on first use. */
export function editorTheme(dark: boolean): string {
  if (!dark) return 'vs';
  if (!defined) {
    monaco.editor.defineTheme(SPUR_DARK_THEME, {
      base: 'vs-dark',
      inherit: true,
      rules: [{ token: 'comment', foreground: '8FBF7F' }],
      colors: {},
    });
    defined = true;
  }
  return SPUR_DARK_THEME;
}
