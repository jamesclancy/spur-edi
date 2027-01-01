import { parse } from 'yaml';
import { z } from 'zod';

/**
 * The landing page's wording check (WP-1001 deliverable 7, Q-1092, REQ-WEB-021): no release-status
 * claim, no host name outside RFC 2606 and no IPv4 address outside the RFC 5737 documentation
 * ranges. Allowed exceptions live in one file, each with a reason.
 */

/** Release-status phrases Q-1092 forbids. "GA" is matched in capitals only, as a word. */
const PHRASES: { label: string; pattern: RegExp }[] = [
  { label: 'production-ready', pattern: /\bproduction-ready\b/gi },
  { label: 'production ready', pattern: /\bproduction\s+ready\b/gi },
  { label: 'released', pattern: /\breleased\b/gi },
  { label: 'v1.0', pattern: /\bv1\.0\b/gi },
  { label: 'generally available', pattern: /\bgenerally\s+available\b/gi },
  { label: 'GA', pattern: /\bGA\b/g },
];

/** RFC 2606 names: the example second-level domains and the reserved top-level domains. */
const RESERVED_HOST = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;

/** RFC 5737 documentation ranges. */
const DOC_RANGES = ['192.0.2.', '198.51.100.', '203.0.113.'];

const exceptionsSchema = z.strictObject({
  exceptions: z
    .array(
      z.strictObject({
        file: z.string().min(1).optional(),
        text: z.string().min(1),
        reason: z.string().trim().min(1),
      }),
    )
    .default([]),
});

export interface WordingException {
  file?: string;
  text: string;
  reason: string;
}

/** Parses the exceptions file; every entry needs a reason. */
export function parseExceptions(
  yamlText: string,
  file: string,
): { exceptions: WordingException[]; problems: string[] } {
  let raw: unknown;
  try {
    raw = parse(yamlText) ?? {};
  } catch (error) {
    return { exceptions: [], problems: [`${file}: not valid YAML: ${(error as Error).message}`] };
  }
  const result = exceptionsSchema.safeParse(raw);
  if (!result.success) {
    return {
      exceptions: [],
      problems: result.error.issues.map(
        (issue) => `${file}: ${issue.path.join('.') || '(root)'}: ${issue.message}`,
      ),
    };
  }
  return { exceptions: result.data.exceptions as WordingException[], problems: [] };
}

export interface WordingFinding {
  file: string;
  line: number;
  text: string;
  reason: string;
}

/** The findings in one line of text; the clean-room scan (WP-911) shares these rules. */
export function findingsInLine(raw: string): { text: string; reason: string }[] {
  // XML namespace names are identifiers, never fetched.
  const line = raw.replace(/\sxmlns(?::[\w-]+)?\s*=\s*(?:"[^"]*"|'[^']*')/g, '');
  const found: { text: string; reason: string }[] = [];
  for (const { label, pattern } of PHRASES) {
    for (const match of line.matchAll(pattern)) {
      found.push({ text: match[0], reason: `release-status phrase "${label}" (Q-1092)` });
    }
  }
  const hosts = [
    // Spur's own `spur://` resource names are not hosts.
    ...[...line.matchAll(/\b([a-z][a-z0-9+.-]*):\/\/(?:[^\s/@"'<>`]*@)?([^\s/:?#"'<>)\],;`]+)/gi)]
      .filter((m) => m[1]?.toLowerCase() !== 'spur')
      .map((m) => m[2]),
    ...[...line.matchAll(/[\w.+-]+@([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi)].map((m) => m[1]),
    ...[...line.matchAll(/\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi)].map((m) => m[0]),
  ];
  for (const host of hosts) {
    if (host === undefined) continue;
    // A template placeholder such as `${host}` or `{tenant}` names no host, but the labels after
    // it do: `${tenant}.realcorp.com` is checked as `realcorp.com`.
    const rest = host.replace(/\$?\{[^}]*\}/g, '').replace(/^[.-]+/, '');
    if (rest !== host && !rest.includes('.')) continue;
    if (/^\[|^\d+(?:\.\d+){3}$|[${}]/.test(rest)) continue;
    const name = rest.replace(/[.!?]+$/, '');
    if (!RESERVED_HOST.test(name)) {
      found.push({ text: name, reason: `host name "${name}" is not an RFC 2606 name` });
    }
  }
  for (const match of line.matchAll(
    /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)/g,
  )) {
    const address = match[0];
    const octets = match.slice(1).map(Number);
    if (octets.some((o) => o > 255)) continue;
    if (!DOC_RANGES.some((range) => address.startsWith(range))) {
      found.push({
        text: address,
        reason: `address ${address} is outside the documentation ranges (RFC 5737)`,
      });
    }
  }
  return found;
}

/** Scans one file's text; an exception matches its text, and its file when it names one. */
export function checkWording(
  file: string,
  content: string,
  exceptions: readonly WordingException[] = [],
): WordingFinding[] {
  const findings: WordingFinding[] = [];
  content.split('\n').forEach((line, index) => {
    for (const found of findingsInLine(line)) {
      const allowed = exceptions.some(
        (e) => e.text === found.text && (e.file === undefined || e.file === file),
      );
      if (!allowed) findings.push({ file, line: index + 1, ...found });
    }
  });
  return findings;
}
