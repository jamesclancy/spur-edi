// Service segments (UNH, UNT, UNS) from the UN/EDIFACT application level syntax rules,
// ISO 9735 annex B, as printed in the directory's Part 4 chapter 2.2 (D422). Amendment 1
// (1992, syntax version 3, D4232A) changes only character sets, so annex B also holds for
// syntax version 3 (Q-031 point 2). Layout of one segment:
//
//   Segment: UNT, Message Trailer
//   Function: To end and check the completeness of a Message
//   Ref.   Repr.       Name                       Remarks
//   0074   n..6    M   NUMBER OF SEGMENTS IN THE  Control count
//                      MESSAGE                    including UNH and UNT
//   S009           M   MESSAGE IDENTIFIER         (a composite; its components follow)
import { SpurError } from '@spur/domain';
import type { ComponentRef, SegmentDef, SegmentElementRef, Status } from './directory.ts';
import { isRepresentation } from './repr.ts';
import { joinParagraphs, sentenceCase } from './text.ts';

/** A service segment plus the remarks the syntax rules give per data element. */
export interface ServiceSegments {
  segments: Map<string, SegmentDef>;
  /** Remarks by `<segment tag>/<element or composite id>`. */
  remarks: Map<string, string>;
}

const SEGMENT = /^\s*Segment:\s+([A-Z]{3}),\s*(.+)$/;
const FUNCTION = /^\s*Function:\s*(.*)$/;
const ELEMENT = /^\s(\d{4})\s+(\S+)\s+([MC])\s{2,}(\S.*)$/;
const COMPOSITE = /^\s(S\d{3})\s+([MC])\s{2,}(\S.*)$/;
const RULE = /^\s*(?:_{5,}|={5,})\s*$/;

/** Splits `NAME OF THING   Remarks text` at the first run of two or more blanks. */
function splitNameRemarks(text: string): { name: string; remarks: string } {
  const match = /^(.*?)(?:\s{2,}(\S.*))?$/.exec(text.trim()) as RegExpExecArray;
  return { name: (match[1] as string).trim(), remarks: (match[2] ?? '').trim() };
}

interface Pending {
  id: string;
  name: string[];
  remarks: string[];
  status: Status;
  repr?: string;
  nameColumn: number;
}

export function parseServiceSegments(text: string, file = 'D422'): ServiceSegments {
  const segments = new Map<string, SegmentDef>();
  const remarks = new Map<string, string>();
  const all = text.split('\n');
  // Only annex B holds the service segment specifications.
  const annexB = all.findIndex((l) => /^ANNEX B\b/.test(l));
  const after = annexB < 0 ? -1 : all.findIndex((l, n) => n > annexB && /^ANNEX [C-Z]\b/.test(l));
  const lines = all.slice(Math.max(annexB, 0), after < 0 ? all.length : after);
  for (let i = 0; i < lines.length; i++) {
    const header = SEGMENT.exec(lines[i] as string);
    if (header === null) continue;
    const tag = header[1] as string;
    const def: SegmentDef = { tag, name: sentenceCase(header[2] as string), elements: [] };
    let composite: SegmentElementRef | undefined;
    let pending: Pending | undefined;
    const flush = (): void => {
      if (pending === undefined) return;
      const name = sentenceCase(pending.name.join(' '));
      const remark = joinParagraphs([pending.remarks]);
      if (remark !== '') remarks.set(`${tag}/${pending.id}`, remark);
      if (pending.repr === undefined) {
        composite = { id: pending.id, name, status: pending.status, components: [] };
        def.elements.push(composite);
      } else if (composite !== undefined) {
        const component: ComponentRef = {
          id: pending.id,
          name,
          status: pending.status,
          repr: pending.repr,
        };
        composite.components?.push(component);
      } else {
        def.elements.push({ id: pending.id, name, status: pending.status, repr: pending.repr });
      }
      pending = undefined;
    };
    for (i++; i < lines.length && !SEGMENT.test(lines[i] as string); i++) {
      const line = lines[i] as string;
      const fn = FUNCTION.exec(line);
      if (fn !== null && def.description === undefined) {
        const parts = [fn[1] as string];
        while (
          (lines[i + 1] ?? '').trim() !== '' &&
          !/^\s*(Ref\.|NOTE)/.test(lines[i + 1] as string)
        ) {
          parts.push(lines[++i] as string);
        }
        def.description = joinParagraphs([parts]);
        continue;
      }
      if (RULE.test(line)) {
        flush();
        composite = undefined;
        continue;
      }
      const element = ELEMENT.exec(line);
      const comp = COMPOSITE.exec(line);
      if (element !== null && isRepresentation(element[2] as string)) {
        flush();
        const split = splitNameRemarks(element[4] as string);
        pending = {
          id: element[1] as string,
          repr: element[2] as string,
          status: element[3] as Status,
          name: [split.name],
          remarks: [split.remarks],
          nameColumn: line.indexOf(element[4] as string),
        };
        continue;
      }
      if (comp !== null) {
        flush();
        const split = splitNameRemarks(comp[3] as string);
        pending = {
          id: comp[1] as string,
          status: comp[2] as Status,
          name: [split.name],
          remarks: [split.remarks],
          nameColumn: line.indexOf(comp[3] as string),
        };
        continue;
      }
      if (pending !== undefined && line.trim() !== '' && /^\s/.test(line)) {
        // A continuation: the wrapped name sits in the name column, remarks further right.
        const start = line.length - line.trimStart().length;
        if (start <= pending.nameColumn + 1) {
          const split = splitNameRemarks(line);
          pending.name.push(split.name);
          if (split.remarks !== '') pending.remarks.push(split.remarks);
        } else {
          pending.remarks.push(line.trim());
        }
        continue;
      }
      if (line.trim() === '' || !/^\s/.test(line)) flush();
    }
    flush();
    i--;
    if (def.elements.length === 0) {
      throw new SpurError('PARSE_SYNTAX', `${file}: service segment ${tag} has no data elements`);
    }
    segments.set(tag, def);
  }
  return { segments, remarks };
}
