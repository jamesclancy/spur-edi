import { parse } from 'yaml';
import { type ZodType, z } from 'zod';

/**
 * The landing page's five parts, in their fixed order (REQ-WEB-019). The id is the part's stable
 * anchor; the title is written in `landing.yaml`.
 */
export const PART_IDS = [
  'use-cases',
  'who-can-use-it',
  'feature-tour',
  'how-it-works',
  'get-started',
] as const;

/** An asset may sit in the generated folders `shots/` or `clips/` (WP-1002). */
const FOLDER = '(?:(?:shots|clips)/)?';
const fileName = (ext: string) =>
  z.string().regex(new RegExp(`^${FOLDER}[a-z0-9][a-z0-9-]*\\.${ext}$`), {
    message: `a file name in lower case, letters, digits and hyphens, ending in .${ext}`,
  });
const stillName = z.string().regex(new RegExp(`^${FOLDER}[a-z0-9][a-z0-9-]*\\.(?:png|svg)$`), {
  message: 'a file name in lower case, letters, digits and hyphens, ending in .png or .svg',
});
const text = z.string().trim().min(1);

const imageSchema = z.strictObject({
  light: stillName,
  dark: stillName,
  alt: text,
  caption: text.optional(),
});
const clipSchema = z.strictObject({
  file: fileName('webm'),
  poster: fileName('png'),
  caption: text,
  /** The text alternative: the steps the clip shows, in order (Q-1161). */
  steps: z.array(text).min(1),
});
const diagramSchema = z.strictObject({ file: fileName('svg'), caption: text.optional() });

export type ImageBlock = z.infer<typeof imageSchema>;
export type ClipBlock = z.infer<typeof clipSchema>;
export type DiagramBlock = z.infer<typeof diagramSchema>;

export type Block =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'markdown'; key: string; file: string }
  | { kind: 'image'; key: string; image: ImageBlock }
  | { kind: 'clip'; key: string; clip: ClipBlock }
  | { kind: 'diagram'; key: string; diagram: DiagramBlock };

export interface Part {
  id: (typeof PART_IDS)[number];
  title: string;
  blocks: Block[];
}

export interface LandingSource {
  title: string;
  summary: string;
  parts: Part[];
}

const BLOCK_SCHEMAS: Record<Block['kind'], ZodType> = {
  text: text,
  markdown: fileName('md'),
  image: imageSchema,
  clip: clipSchema,
  diagram: diagramSchema,
};

const partSchema = z.strictObject({
  id: z.string(),
  title: text,
  blocks: z.array(z.unknown()).min(1),
});
const sourceSchema = z.strictObject({
  title: text,
  summary: text,
  parts: z.array(z.unknown()),
});

const keyOf = (path: readonly PropertyKey[]) => path.map(String).join('.');

function issues(file: string, prefix: string, error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const base = keyOf(issue.path);
    const at = [prefix, base].filter((p) => p !== '').join('.');
    if (issue.code === 'unrecognized_keys') {
      return issue.keys
        .map((key) => `${file}: ${[at, key].filter((p) => p !== '').join('.')}: unknown key`)
        .join('\n');
    }
    return `${file}: ${at === '' ? '(root)' : at}: ${issue.message}`;
  });
}

function parseBlock(
  file: string,
  key: string,
  raw: unknown,
  problems: string[],
): Block | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(
      `${file}: ${key}: a block is a map with one of ${Object.keys(BLOCK_SCHEMAS).join(', ')}`,
    );
    return undefined;
  }
  const keys = Object.keys(raw);
  const kind = keys[0] as Block['kind'] | undefined;
  if (keys.length !== 1 || kind === undefined || !(kind in BLOCK_SCHEMAS)) {
    for (const k of keys.filter((k) => !(k in BLOCK_SCHEMAS))) {
      problems.push(`${file}: ${key}.${k}: unknown key`);
    }
    problems.push(
      `${file}: ${key}: a block holds exactly one of ${Object.keys(BLOCK_SCHEMAS).join(', ')}`,
    );
    return undefined;
  }
  const result = BLOCK_SCHEMAS[kind].safeParse((raw as Record<string, unknown>)[kind]);
  if (!result.success) {
    problems.push(...issues(file, `${key}.${kind}`, result.error));
    return undefined;
  }
  const value = result.data;
  switch (kind) {
    case 'text':
      return { kind, key, text: value as string };
    case 'markdown':
      return { kind, key, file: value as string };
    case 'image':
      return { kind, key, image: value as ImageBlock };
    case 'clip':
      return { kind, key, clip: value as ClipBlock };
    case 'diagram':
      return { kind, key, diagram: value as DiagramBlock };
  }
}

/** Parses and validates `landing.yaml`; every problem names the file and the key. */
export function parseLanding(
  yamlText: string,
  file = 'landing.yaml',
): { source?: LandingSource; problems: string[] } {
  let raw: unknown;
  try {
    raw = parse(yamlText);
  } catch (error) {
    return { problems: [`${file}: not valid YAML: ${(error as Error).message}`] };
  }
  const top = sourceSchema.safeParse(raw);
  if (!top.success) return { problems: issues(file, '', top.error) };
  const problems: string[] = [];
  const parts: Part[] = [];
  top.data.parts.forEach((rawPart, index) => {
    const result = partSchema.safeParse(rawPart);
    if (!result.success) {
      problems.push(...issues(file, `parts.${index}`, result.error));
      return;
    }
    const expected = PART_IDS[index];
    const { id } = result.data;
    if (id !== expected) {
      const known = (PART_IDS as readonly string[]).includes(id);
      problems.push(
        `${file}: parts.${index}.id: expected "${expected ?? '(none)'}", found "${id}"${
          known ? ' (parts out of order)' : ''
        }; the parts are ${PART_IDS.join(', ')} in that order`,
      );
      return;
    }
    const blocks: Block[] = [];
    result.data.blocks.forEach((rawBlock, b) => {
      const block = parseBlock(file, `parts.${index}.blocks.${b}`, rawBlock, problems);
      if (block !== undefined) blocks.push(block);
    });
    parts.push({ id, title: result.data.title, blocks });
  });
  for (const id of PART_IDS.slice(top.data.parts.length)) {
    problems.push(`${file}: parts: missing part "${id}"`);
  }
  if (problems.length > 0) return { problems };
  return { source: { title: top.data.title, summary: top.data.summary, parts }, problems };
}
