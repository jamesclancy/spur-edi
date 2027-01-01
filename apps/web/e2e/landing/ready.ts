import { expect, type Locator } from '@playwright/test';

// WP-1002b: the landing capture runs against `next dev`, where a screen is visible well before
// React has hydrated it. A click or a file set on a control before then is lost: the button does
// nothing, or the form submits natively with an empty file field. The capture therefore acts on a
// control only once React has attached its handlers to it. React marks every element it has
// hydrated with an own property named `__reactProps$<random>`; an element the server rendered and
// React has not reached yet has none.

const REACT_PROPS = '__reactProps$';
/** `next dev` compiles and hydrates a route on its first visit (as capture.spec.ts's PAGE_TIMEOUT). */
const HYDRATE_TIMEOUT = 90_000;

/** True when an element's own property names show React has hydrated it. */
export function hasReactHandlers(keys: readonly string[]): boolean {
  return keys.some((key) => key.startsWith(REACT_PROPS));
}

/** Waits until React has hydrated the element the locator finds. */
export async function whenHydrated(
  control: Locator,
  { timeout = HYDRATE_TIMEOUT }: { timeout?: number } = {},
): Promise<void> {
  await expect(control).toBeAttached({ timeout });
  await expect
    .poll(
      async () => hasReactHandlers(await control.evaluate((el) => Object.getOwnPropertyNames(el))),
      { timeout, message: 'the control is hydrated' },
    )
    .toBe(true);
}

/** A file handed to a file field, as Playwright's setInputFiles takes it. */
export interface FilePayload {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

/** Sets a file on a hydrated file field and checks the field holds exactly that file. */
export async function chooseFile(input: Locator, file: FilePayload): Promise<void> {
  await whenHydrated(input);
  await input.setInputFiles(file);
  await expect
    .poll(
      () => input.evaluate((el) => [...((el as HTMLInputElement).files ?? [])].map((f) => f.name)),
      { message: `the file field holds ${file.name}` },
    )
    .toEqual([file.name]);
}
