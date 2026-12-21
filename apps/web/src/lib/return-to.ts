/** A same-site path to return to after sign-in; anything else (absolute, `//host`) becomes `/`. */
export function safeReturnTo(value: string | null | undefined): string {
  if (!value?.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  return value;
}
