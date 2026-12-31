import { parse } from 'yaml';
import { z } from 'zod';

/** A guide page path: relative, forward slashes, ending in `.md`, never leaving the guide. */
const pagePath = z.string().regex(/^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[a-z0-9][a-z0-9._/-]*\.md$/, {
  message: 'a page is a relative path to a .md file inside the guide (lower case)',
});

const navSchema = z
  .object({
    title: z.string().min(1),
    home: pagePath,
    sections: z
      .array(
        z
          .object({
            title: z.string().min(1),
            pages: z.array(pagePath).min(1),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type Nav = z.infer<typeof navSchema>;

export interface NavResult {
  nav?: Nav;
  problems: string[];
}

/** Parses and validates `nav.yaml`; a page listed twice is a problem. */
export function parseNav(source: string, file = 'nav.yaml'): NavResult {
  let raw: unknown;
  try {
    raw = parse(source);
  } catch (error) {
    return { problems: [`${file}: not valid YAML: ${(error as Error).message}`] };
  }
  const result = navSchema.safeParse(raw);
  if (!result.success) {
    return {
      problems: result.error.issues.map(
        (issue) => `${file}: ${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
    };
  }
  const nav = result.data;
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const page of navPages(nav)) {
    if (seen.has(page)) problems.push(`${file}: ${page} is listed more than once`);
    seen.add(page);
  }
  return { nav, problems };
}

/** Every page in navigation order: the home page, then each section's pages. */
export function navPages(nav: Nav): string[] {
  return [nav.home, ...nav.sections.flatMap((section) => section.pages)];
}
