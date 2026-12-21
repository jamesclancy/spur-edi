import { SpurError } from '@spur/domain';
import { parseFilenameTemplate, renderFilename } from '../filename.ts';
import type { ChannelCtx, OutgoingFile } from '../types.ts';

// The `smtp` subject template uses the REQ-CH-001 placeholders. Unlike a filename, a subject
// may hold any printable text. `{counter:key}` is refused: a subject never allocates counters.
// A placeholder whose value the deliver stage did not supply renders empty. SPEC-Q-131

const PLACEHOLDER = /\{([^{}]*)\}/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** Validates a subject template; returns an issue message or undefined. */
export function subjectTemplateIssue(template: string): string | undefined {
  if (/[{}]/.test(template.replace(PLACEHOLDER, ''))) return 'Unmatched brace in subject';
  for (const [, body] of template.matchAll(PLACEHOLDER)) {
    try {
      const [token] = parseFilenameTemplate(`{${body}}`);
      if (token?.kind === 'counter') return 'Counters are not allowed in a subject';
    } catch {
      return 'Unknown or malformed placeholder in subject';
    }
  }
  return undefined;
}

/** Renders the subject for one send, in the channel's time zone, on one line. */
export async function renderSubject(
  template: string,
  file: OutgoingFile,
  ctx: Pick<ChannelCtx, 'clock' | 'channel'>,
): Promise<string> {
  const values: Record<string, string | undefined> = {
    ...file.templateValues,
    artifactId: file.artifactId,
  };
  const parts: string[] = [];
  let last = 0;
  for (const match of template.matchAll(PLACEHOLDER)) {
    parts.push(template.slice(last, match.index));
    last = match.index + match[0].length;
    const [token] = parseFilenameTemplate(match[0]);
    if (token?.kind === 'value') parts.push(values[token.name] ?? '');
    else if (token?.kind === 'date' || token?.kind === 'time') {
      parts.push(
        await renderFilename(
          match[0],
          { artifactId: file.artifactId },
          {
            clock: ctx.clock,
            timezone: ctx.channel.timezone,
          },
        ),
      );
    } else {
      throw new SpurError('CONFIG_INVALID', 'Counters are not allowed in a subject');
    }
  }
  parts.push(template.slice(last));
  return parts.join('').replace(CONTROL, ' ').trim();
}
