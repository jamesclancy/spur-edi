'use client';
import {
  Button,
  cn,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  focusRing,
} from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { decodePayload } from '../../lib/payload-view/decode';
import {
  AS_RECEIVED,
  type Formatted,
  formatPayload,
  viewKind,
} from '../../lib/payload-view/format';
import { MAX_VIEW_BYTES, PAGE_BYTES, readCapped } from '../../lib/payload-view/read';
import { ArtifactDownloadQuery } from '../../lib/trace-query';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

export interface PayloadViewerProps {
  artifactId: string;
  /** Shown in the text region's label: a file name or a document's reference. */
  name: string;
  editype?: string | null;
  /** A document's view shows the whole inbound file that holds it (Q-284, Q-1003). */
  isDocument?: boolean;
}

/** Opens a fresh presigned URL: the full file, audited like every download (REQ-API-005). */
async function downloadFull(tenant: string, id: string): Promise<void> {
  const data = await clientQuery(ArtifactDownloadQuery, tenant, { id });
  if (data.artifact) window.location.assign(data.artifact.downloadUrl);
}

const bytesLabel = (n: number) => `${n.toLocaleString('en-US')} bytes`;
const kibLabel = (n: number) =>
  n >= 1024 * 1024 ? `${n / (1024 * 1024)} MiB` : `${Math.round(n / 1024)} KiB`;

/**
 * Text payload viewer (WP-842, REQ-WEB-017). Each load resolves `Artifact.downloadUrl`, so the API
 * audits it as `artifact.download` (Q-1002), then reads at most 256 KiB of the presigned URL
 * (Q-1001). Partner content is rendered only as React text: never as HTML, never evaluated
 * (REQ-SEC-004, Q-481).
 */
export function PayloadViewer({ artifactId, name, editype, isDocument }: PayloadViewerProps) {
  const tenant = useTenant();
  const reasonId = useId();
  const copyRawId = useId();
  const [limit, setLimit] = useState(PAGE_BYTES);
  const [mode, setMode] = useState<'raw' | 'format'>('raw');
  const [wrap, setWrap] = useState(false);
  const [notice, setNotice] = useState('');
  const payload = useQuery({
    queryKey: ['payload-view', tenant, artifactId, limit],
    queryFn: async () => {
      const data = await clientQuery(ArtifactDownloadQuery, tenant, { id: artifactId });
      if (!data.artifact) throw new Error('The payload was not found');
      const response = await fetch(data.artifact.downloadUrl, {
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      return readCapped(response, limit);
    },
    // Every fetch is an audited download: no retries, no background refetches, no cache reuse.
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: (previous) => previous,
  });
  const read = payload.data;
  const decoded = useMemo(
    () => (read ? decodePayload(read.bytes, read.truncated) : undefined),
    [read],
  );
  const rawText = decoded && !decoded.binary ? decoded.text : '';
  const kind = viewKind(editype, rawText);
  const formatted = useMemo<Formatted | undefined>(
    () => (mode === 'format' && rawText ? formatPayload(kind, rawText) : undefined),
    [mode, kind, rawText],
  );
  const shownText = formatted?.ok && formatted.kind === 'text' ? formatted.text : rawText;
  const formatting = formatted?.ok === true;
  // A failed Format leaves the raw text up and says why in the live region.
  const formatFailure =
    formatted && !formatted.ok
      ? read?.truncated && (kind === 'json' || kind === 'xml')
        ? 'Only part of the file is loaded, so it cannot be formatted. Load more or download the full file.'
        : formatted.reason
      : '';

  const toFormat = () => {
    setMode('format');
    setNotice('');
  };
  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice('Copied');
    } catch {
      setNotice('Could not copy to the clipboard');
    }
  };

  const formatDisabledReason = kind === 'text' ? AS_RECEIVED : '';
  const canLoadMore = read?.truncated === true && limit < MAX_VIEW_BYTES;
  const loading = payload.isFetching;

  return (
    <section
      aria-label={`Payload viewer for ${name}`}
      data-testid="payload-viewer"
      className="flex flex-col gap-2 rounded-md border border-border p-2"
    >
      {isDocument && (
        <p className="text-sm text-fg-muted">
          Showing the file that holds this document; the document is one part of it.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <fieldset className="flex gap-0">
          <legend className="sr-only">View mode</legend>
          <Button
            variant={formatting ? 'secondary' : 'primary'}
            className="rounded-r-none"
            aria-pressed={!formatting}
            onClick={() => {
              setMode('raw');
              setNotice('');
            }}
            disabled={!decoded || decoded.binary}
          >
            Raw
          </Button>
          <Button
            variant={formatting ? 'primary' : 'secondary'}
            className="rounded-l-none"
            aria-pressed={formatting}
            aria-describedby={formatDisabledReason ? reasonId : undefined}
            onClick={toFormat}
            disabled={!decoded || decoded.binary || formatDisabledReason !== ''}
          >
            Format
          </Button>
        </fieldset>
        {/* Q-1004: formatted text is for reading only, so Copy always copies the raw text. */}
        <Button
          variant="secondary"
          aria-describedby={formatting ? copyRawId : undefined}
          onClick={() => void copy(rawText)}
          disabled={!decoded || decoded.binary}
        >
          Copy raw
        </Button>
        <Button
          variant="secondary"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
          disabled={!decoded || decoded.binary}
        >
          Wrap lines
        </Button>
        {canLoadMore && (
          <Button
            variant="secondary"
            onClick={() => setLimit(Math.min(limit + PAGE_BYTES, MAX_VIEW_BYTES))}
            disabled={loading}
          >
            Load more
          </Button>
        )}
        <Button variant="secondary" onClick={() => void downloadFull(tenant, artifactId)}>
          Download full file
        </Button>
        {formatting && (
          <span id={copyRawId} className="text-xs text-fg-muted">
            Formatted text is for reading only; Copy raw copies the file as received.
          </span>
        )}
        {formatDisabledReason && decoded && !decoded.binary && (
          <span id={reasonId} className="text-xs text-fg-muted">
            {formatDisabledReason}
          </span>
        )}
      </div>
      <p aria-live="polite" className="min-h-5 text-sm">
        {notice || formatFailure}
      </p>
      {payload.isError ? (
        <p role="alert" className="text-sm text-danger">
          Could not load the payload: {payload.error.message}
        </p>
      ) : !read || !decoded ? (
        <p className="text-sm">Loading…</p>
      ) : decoded.binary ? (
        <p className="text-sm">This payload is binary; download it to open it.</p>
      ) : (
        <>
          {read.truncated && (
            <p className="text-sm text-fg-muted">
              {`Showing the first ${kibLabel(read.bytes.byteLength)}`}
              {read.totalBytes == null ? '' : ` of ${bytesLabel(read.totalBytes)}`}
              {read.bytes.byteLength >= MAX_VIEW_BYTES
                ? '. Download the full file to see the rest.'
                : ''}
            </p>
          )}
          {formatted?.ok && formatted.kind === 'table' ? (
            <CsvTable name={name} rows={formatted.rows} totalRows={formatted.totalRows} />
          ) : (
            <TextRegion name={name} text={shownText} wrap={wrap} />
          )}
        </>
      )}
    </section>
  );
}

/** The text with a line-number gutter; the gutter is hidden from assistive tech and copying. */
function TextRegion({ name, text, wrap }: { name: string; text: string; wrap: boolean }) {
  const gutter = useMemo(() => {
    let lines = 1;
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
    return Array.from({ length: lines }, (_, i) => i + 1).join('\n');
  }, [text]);
  return (
    <section
      aria-label={`Payload of ${name}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
      tabIndex={0}
      className={cn(
        'flex max-h-[32rem] overflow-auto rounded bg-muted font-mono text-xs',
        focusRing,
      )}
    >
      {/* Line numbers no longer match lines once long lines wrap, so wrapping hides them. */}
      {!wrap && (
        <pre
          aria-hidden="true"
          className="sticky left-0 shrink-0 bg-muted py-2 pr-2 pl-2 text-right text-fg-muted select-none"
        >
          {gutter}
        </pre>
      )}
      <pre
        data-testid="payload-text"
        className={cn('grow py-2 pr-2', wrap ? 'pl-2 break-all whitespace-pre-wrap' : 'pl-1')}
      >
        {text}
      </pre>
    </section>
  );
}

function CsvTable({
  name,
  rows,
  totalRows,
}: {
  name: string;
  rows: string[][];
  totalRows: number;
}) {
  const width = rows.reduce((n, r) => Math.max(n, r.length), 0);
  return (
    <>
      {totalRows > rows.length && (
        <p className="text-sm text-fg-muted">
          {`Showing the first ${rows.length.toLocaleString('en-US')} of ${totalRows.toLocaleString('en-US')} rows`}
        </p>
      )}
      <section
        aria-label={`Payload of ${name}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
        tabIndex={0}
        className={cn('max-h-[32rem] overflow-auto rounded border border-border', focusRing)}
      >
        <table className="text-xs">
          <caption className="sr-only">{`Rows of ${name}`}</caption>
          <tbody>
            {rows.map((row, r) => (
              // Rows have no identity beyond their position in the file.
              <tr key={r} className="border-b border-border">
                <th scope="row" className="px-2 py-1 text-right font-normal text-fg-muted">
                  {r + 1}
                </th>
                {Array.from({ length: width }, (_, c) => (
                  <td key={c} className="px-2 py-1 font-mono whitespace-pre">
                    {row[c] ?? ''}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}

/** The viewer in a dialog, titled with the file name: the inbound and outbound lists' View. */
export function PayloadDialog(props: PayloadViewerProps & { onClose: () => void }) {
  const { onClose, ...viewer } = props;
  return (
    <DialogRoot open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-auto">
        <DialogTitle className="text-lg font-semibold break-all">{props.name}</DialogTitle>
        <DialogDescription className="mb-2 text-sm text-fg-muted">
          The payload as text. Format makes it easier to read; Raw shows it as received.
        </DialogDescription>
        <PayloadViewer {...viewer} />
        <div className="mt-3 flex justify-end">
          <DialogClose asChild>
            <Button variant="secondary">Close</Button>
          </DialogClose>
        </div>
      </DialogContent>
    </DialogRoot>
  );
}
