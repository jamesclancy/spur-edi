import { SpurError } from '@spur/domain';
import type { Clock, TrackingStore } from '@spur/ports';

// REQ-CH-001 outbound filename templates. Hook-script names (REQ-SCR-012) are out of scope
// here and belong to deliver (WP-307).

export const FILENAME_PLACEHOLDERS = [
  'partner',
  'messageType',
  'controlRef',
  'businessRef',
  'artifactId',
  'date',
  'time',
  'counter',
] as const;
export type FilenamePlaceholder = (typeof FILENAME_PLACEHOLDERS)[number];

export type FilenameToken =
  | { kind: 'text'; text: string }
  | { kind: 'value'; name: 'partner' | 'messageType' | 'controlRef' | 'businessRef' | 'artifactId' }
  | { kind: 'date'; format: string }
  | { kind: 'time'; format: string }
  | { kind: 'counter'; key: string };

export interface FilenameValues {
  partner?: string | undefined;
  messageType?: string | undefined;
  controlRef?: string | undefined;
  businessRef?: string | undefined;
  artifactId: string;
}

/** Allocates the `index`-th counter of one rendering; a repeat returns the same number. */
export type CounterAllocator = (key: string, index: number) => Promise<bigint>;

export interface FilenameDeps {
  clock: Clock;
  /** IANA time zone of the channel, for `{date}` and `{time}`. */
  timezone: string;
  /** Needed only when the template has `{counter:key}`. */
  counter?: CounterAllocator;
}

/** Characters no remote file system or protocol here accepts in a name. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects.
const ILLEGAL = /[/\\:*?"<>|\u0000-\u001f\u007f]/;
const MAX_NAME_LENGTH = 255;
const DATE_FORMAT = /^(?:YYYY|YY|MM|DD|[-_.])+$/;
const TIME_FORMAT = /^(?:HH|mm|ss|SSS|[-_.])+$/;
const COUNTER_KEY = /^[A-Za-z0-9._-]{1,100}$/;
const VALUE_NAMES = new Set(['partner', 'messageType', 'controlRef', 'businessRef', 'artifactId']);

/**
 * Counter allocations of filename templates use call indexes from this base, so they never
 * share an allocation item with a mapping script's `ctx.counters.next` calls on one artifact.
 */
export const FILENAME_COUNTER_CALL_INDEX_BASE = 1_000_000;

const invalid = (message: string, details: Record<string, unknown> = {}): SpurError =>
  new SpurError('CONFIG_INVALID', message, { details });

/**
 * Parses and validates a template. Unknown placeholders, bad formats or counter keys, stray
 * braces and characters illegal in remote filenames fail with CONFIG_INVALID.
 */
export function parseFilenameTemplate(template: string): FilenameToken[] {
  if (template.length === 0 || template.length > 1024) {
    throw invalid('Filename template must have 1 to 1024 characters');
  }
  const tokens: FilenameToken[] = [];
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf('{', i);
    const close = template.indexOf('}', i);
    if (close !== -1 && (open === -1 || close < open)) {
      throw invalid('Filename template has an unmatched }', { position: close });
    }
    if (open === -1) {
      tokens.push(text(template.slice(i)));
      break;
    }
    if (open > i) tokens.push(text(template.slice(i, open)));
    const end = template.indexOf('}', open);
    if (end === -1) throw invalid('Filename template has an unmatched {', { position: open });
    tokens.push(placeholder(template.slice(open + 1, end)));
    i = end + 1;
  }
  return tokens;
}

function text(value: string): FilenameToken {
  if (ILLEGAL.test(value)) {
    throw invalid('Filename template has characters not allowed in a remote filename');
  }
  return { kind: 'text', text: value };
}

function placeholder(body: string): FilenameToken {
  const colon = body.indexOf(':');
  const name = colon === -1 ? body : body.slice(0, colon);
  const arg = colon === -1 ? undefined : body.slice(colon + 1);
  if (VALUE_NAMES.has(name) && arg === undefined) {
    return { kind: 'value', name: name as Extract<FilenameToken, { kind: 'value' }>['name'] };
  }
  if (name === 'date' && (arg === undefined || DATE_FORMAT.test(arg))) {
    return { kind: 'date', format: arg ?? 'YYYYMMDD' };
  }
  if (name === 'time' && (arg === undefined || TIME_FORMAT.test(arg))) {
    return { kind: 'time', format: arg ?? 'HHmmss' };
  }
  if (name === 'counter' && arg !== undefined && COUNTER_KEY.test(arg)) {
    return { kind: 'counter', key: arg };
  }
  throw invalid('Unknown or malformed filename placeholder', { placeholder: name });
}

/** Validation-time check of a template (CONFIG_INVALID). */
export function validateFilenameTemplate(template: string): void {
  parseFilenameTemplate(template);
}

interface LocalParts {
  YYYY: string;
  MM: string;
  DD: string;
  HH: string;
  mm: string;
  ss: string;
  SSS: string;
}

function localParts(date: Date, timezone: string): LocalParts {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw invalid('Invalid channel time zone', { timezone });
  }
  const parts = Object.fromEntries(format.formatToParts(date).map((p) => [p.type, p.value]));
  return {
    YYYY: String(parts.year).padStart(4, '0'),
    MM: String(parts.month),
    DD: String(parts.day),
    HH: String(parts.hour),
    mm: String(parts.minute),
    ss: String(parts.second),
    SSS: String(date.getUTCMilliseconds()).padStart(3, '0'),
  };
}

function formatParts(format: string, parts: LocalParts): string {
  return format.replace(/YYYY|YY|MM|DD|HH|mm|ss|SSS/g, (token) =>
    token === 'YY' ? parts.YYYY.slice(-2) : parts[token as keyof LocalParts],
  );
}

/**
 * Renders an outbound filename (REQ-CH-001). `{date}` and `{time}` come from the Clock port in
 * the channel's time zone; `{counter:key}` comes from the allocator, so a repeat for the same
 * artifact returns the same number. A missing value or a value with characters illegal in a
 * remote filename fails with CONFIG_INVALID.
 */
export async function renderFilename(
  template: string,
  values: FilenameValues,
  deps: FilenameDeps,
): Promise<string> {
  const tokens = parseFilenameTemplate(template);
  let parts: LocalParts | undefined;
  const local = (): LocalParts => {
    parts ??= localParts(deps.clock.now(), deps.timezone);
    return parts;
  };
  let counterIndex = 0;
  let name = '';
  for (const token of tokens) {
    switch (token.kind) {
      case 'text':
        name += token.text;
        break;
      case 'value': {
        const value = values[token.name];
        if (value === undefined || value === '') {
          throw invalid('Filename placeholder has no value', { placeholder: token.name });
        }
        if (ILLEGAL.test(value)) {
          throw invalid('Filename value has characters not allowed in a remote filename', {
            placeholder: token.name,
          });
        }
        name += value;
        break;
      }
      case 'date':
      case 'time':
        name += formatParts(token.format, local());
        break;
      case 'counter': {
        if (deps.counter === undefined) {
          throw invalid('Filename template uses a counter but no allocator was given', {
            key: token.key,
          });
        }
        name += String(await deps.counter(token.key, counterIndex++));
        break;
      }
    }
  }
  return checkFilename(name);
}

/** Returns a remote name that is safe as one file in the channel's folder, else CONFIG_INVALID. */
export function checkFilename(name: string): string {
  if (
    name === '' ||
    name === '.' ||
    name === '..' ||
    name.length > MAX_NAME_LENGTH ||
    ILLEGAL.test(name)
  ) {
    throw invalid('The filename is not a valid remote filename');
  }
  return name;
}

/**
 * Counter allocator over `TrackingStore.allocateCounter` with the artifact as owner, so a
 * repeated rendering for one artifact returns the same numbers.
 */
export function createCounterAllocator(
  tracking: Pick<TrackingStore, 'allocateCounter'>,
  tenantId: string,
  artifactId: string,
): CounterAllocator {
  return (key, index) =>
    tracking.allocateCounter(tenantId, key, {
      artifactId,
      callIndex: FILENAME_COUNTER_CALL_INDEX_BASE + index,
    });
}

/** Temporary upload name for upload-then-rename (REQ-CH-001, REQ-ENG-006). */
export function tempName(finalName: string): string {
  return `.${finalName}.spur-tmp`;
}

/** True for a name `tempName` made: an upload still in progress, never picked up inbound. */
export function isTempName(name: string): boolean {
  return name.startsWith('.') && name.endsWith('.spur-tmp') && name.length > '..spur-tmp'.length;
}
