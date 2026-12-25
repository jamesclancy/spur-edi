// SC 2.5.3 Label in Name (WP-540): the words of a control's visible text, in order, inside the
// words of its accessible name, ignoring case and punctuation as axe's
// `label-content-name-mismatch` does.
const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

export function nameContainsText(name: string, visible: string): boolean {
  const n = ` ${words(name).join(' ')} `;
  const v = words(visible).join(' ');
  return v !== '' && n.includes(` ${v} `);
}
