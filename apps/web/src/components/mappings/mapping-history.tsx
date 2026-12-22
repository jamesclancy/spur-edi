'use client';
import { Button, cn, Time } from '@spur/ui';
import { useState } from 'react';
import { sideBySide } from '../../lib/mappings/diff';

export interface HistoryVersion {
  id: string;
  version: number;
  status: 'DRAFT' | 'PUBLISHED';
  source: string;
  notes?: string | null;
  createdAt: string;
  createdBy?: { name?: string | null; email: string } | null;
}

const ROW_TONE = {
  same: '',
  changed: 'bg-muted',
  removed: 'bg-muted',
  added: 'bg-muted',
} as const;

/** Side-by-side diff between a version and the draft (WP-528 history, REQ-SCR-010). */
function SideBySide({
  before,
  after,
  label,
}: {
  before: { title: string; source: string };
  after: { title: string; source: string };
  label: string;
}) {
  const rows = sideBySide(before.source, after.source);
  return (
    <section
      aria-label={label}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
      tabIndex={0}
      className="mt-2 max-h-[50vh] overflow-auto rounded border border-border text-xs"
    >
      <table className="w-full border-collapse font-mono">
        <caption className="sr-only">{label}</caption>
        <thead>
          <tr className="border-b border-border text-left font-sans">
            <th scope="col" colSpan={2} className="px-2 py-1 font-medium">
              {before.title}
            </th>
            <th scope="col" colSpan={2} className="px-2 py-1 font-medium">
              {after.title}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} data-op={r.op} className={ROW_TONE[r.op]}>
              <td className="w-8 px-1 text-right text-fg-muted">{r.left?.no ?? ''}</td>
              <td className="whitespace-pre px-1">
                {r.left && r.op !== 'same' ? <del>{r.left.text}</del> : (r.left?.text ?? '')}
              </td>
              <td className="w-8 border-l border-border px-1 text-right text-fg-muted">
                {r.right?.no ?? ''}
              </td>
              <td className="whitespace-pre px-1">
                {r.right && r.op !== 'same' ? <ins>{r.right.text}</ins> : (r.right?.text ?? '')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/**
 * History (WP-528, REQ-SCR-010): every version with status, notes, author and time; a
 * side-by-side diff between any version and the draft; and Open, which shows a version in the
 * editor (published versions read-only).
 */
export function MappingHistory({
  versions,
  draft,
  viewing,
  onOpen,
}: {
  versions: readonly HistoryVersion[];
  /** The editor's working source; `version` is the saved draft's number, null when none. */
  draft: { version: number | null; source: string };
  viewing: number | null;
  onOpen: (version: number | null) => void;
}) {
  const [compare, setCompare] = useState<number | null>(null);
  const sorted = [...versions].sort((a, b) => b.version - a.version);
  const compared = sorted.find((v) => v.version === compare);
  return (
    <div className="text-sm">
      {sorted.length === 0 ? (
        <p>No versions yet.</p>
      ) : (
        <table className="w-full border-collapse">
          <caption className="sr-only">Mapping versions</caption>
          <thead>
            <tr className="border-b border-border text-left">
              {['Version', 'Status', 'Notes', 'Author', 'Time'].map((h) => (
                <th key={h} scope="col" className="px-2 py-1 font-medium">
                  {h}
                </th>
              ))}
              <th scope="col" className="px-2 py-1 font-medium">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((v) => {
              const isDraft = draft.version !== null && v.version === draft.version;
              const open = isDraft ? viewing === null : viewing === v.version;
              return (
                <tr key={v.id} className={cn('border-b border-border', open && 'bg-muted')}>
                  <td className="px-2 py-1">v{v.version}</td>
                  <td className="px-2 py-1">{v.status.toLowerCase()}</td>
                  <td className="px-2 py-1">{v.notes ?? ''}</td>
                  <td className="px-2 py-1">{v.createdBy?.name ?? v.createdBy?.email ?? ''}</td>
                  <td className="px-2 py-1">
                    <Time value={v.createdAt} />
                  </td>
                  <td className="flex flex-wrap gap-1 px-2 py-1">
                    <Button
                      variant="ghost"
                      aria-pressed={open}
                      aria-label={`Open version ${v.version}`}
                      onClick={() => onOpen(isDraft ? null : v.version)}
                    >
                      Open
                    </Button>
                    {!isDraft && (
                      <Button
                        variant="ghost"
                        aria-pressed={compare === v.version}
                        aria-label={`Compare version ${v.version} with the draft`}
                        onClick={() => setCompare(compare === v.version ? null : v.version)}
                      >
                        Diff
                      </Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {compared && (
        <SideBySide
          label={`Diff between version ${compared.version} and the draft`}
          before={{
            title: `v${compared.version} (${compared.status.toLowerCase()})`,
            source: compared.source,
          }}
          after={{
            title: draft.version === null ? 'Draft (unsaved)' : `Draft v${draft.version}`,
            source: draft.source,
          }}
        />
      )}
    </div>
  );
}
