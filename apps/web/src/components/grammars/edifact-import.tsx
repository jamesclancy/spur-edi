'use client';
import type { DiscoveryChoices } from '@spur/edifact-directory';
import { Button, Input } from '@spur/ui';
import { useId, useRef, useState } from 'react';
import type { IgnoredEntry } from '../../lib/grammars/edifact/archive';
import type { DirectoryReader } from '../../lib/grammars/edifact/client';
import type { DirectoryRead } from '../../lib/grammars/edifact/read';
import {
  checksumNotice,
  choicesAfter,
  ignoredLabel,
  roleLabel,
  searchMessages,
  serviceNotice,
} from '../../lib/grammars/edifact-import';
import { EXTRA_HELP } from '../../lib/help-links';
import { HelpLink } from '../help-link';

type Phase = { kind: 'idle' } | { kind: 'reading' } | { kind: 'read'; read: DirectoryRead };

const list = (items: readonly string[]) => items.join(', ');

/**
 * The "Import a UN/EDIFACT directory" fields of the New grammar dialog (WP-918): pick the
 * directory files, add files discovery asks for, choose among its candidates, then pick one
 * message type. The files are read by WP-917's reader in the browser and never uploaded; which
 * member fills which role is WP-920's discovery, not decided here. `onPick` gets the chosen
 * message type, or null while none can be saved.
 */
export function EdifactImportFields({
  reader,
  onPick,
}: {
  reader: () => DirectoryReader;
  onPick: (messageType: string | null) => void;
}) {
  const ids = useId();
  const [files, setFiles] = useState<File[]>([]);
  const [choices, setChoices] = useState<DiscoveryChoices | undefined>(undefined);
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [selected, setSelected] = useState<string | null>(null);
  const runs = useRef(0);

  const select = (messageType: string | null) => {
    setSelected(messageType);
    onPick(messageType);
  };

  /** Reads every picked file together, with the choices made so far (WP-917). */
  const run = async (next: File[], nextChoices: DiscoveryChoices | undefined) => {
    runs.current += 1;
    const run = runs.current;
    setFiles(next);
    setChoices(nextChoices);
    select(null);
    if (next.length === 0) {
      setPhase({ kind: 'idle' });
      return;
    }
    setPhase({ kind: 'reading' });
    const read = await reader().read(next, nextChoices);
    // A later pick wins over a read still running.
    if (run === runs.current) setPhase({ kind: 'read', read });
  };

  const read = phase.kind === 'read' ? phase.read : null;
  return (
    <>
      <label className="flex flex-col gap-1 text-sm">
        UN/EDIFACT directory files
        <input
          type="file"
          multiple
          onChange={(e) => void run([...(e.target.files ?? [])], undefined)}
        />
      </label>
      <p className="text-sm text-fg-muted">
        Pick the directory zip you downloaded from UNECE. The files are read in your browser and
        never uploaded; the grammar and its code lists are saved to this tenant only. Spur ships no
        UN/EDIFACT directory. <HelpLink target={EXTRA_HELP.edifactImport} />
      </p>
      {phase.kind === 'reading' && (
        <p role="status" className="text-sm">
          Reading {files.length} file{files.length === 1 ? '' : 's'}…
        </p>
      )}
      {read?.kind === 'refused' && (
        <p role="alert" className="text-sm">
          The directory was not read: {read.message}.
        </p>
      )}
      {read?.kind === 'needs-files' && (
        <section aria-labelledby={`${ids}-needs`} className="flex flex-col gap-2 text-sm">
          <h3 id={`${ids}-needs`} className="font-medium">
            Files needed
          </h3>
          <p>
            {read.release ? `The ${read.release} directory` : 'The directory'} has no{' '}
            {list(read.roles.map(roleLabel))}. Add a member named like {read.missing}
            {read.archives.length > 0 ? `, usually in ${list(read.archives)}` : ''}.
          </p>
          {read.hint && <p>{read.hint}</p>}
          <label className="flex flex-col gap-1">
            Add files
            <input
              type="file"
              multiple
              onChange={(e) => void run([...files, ...(e.target.files ?? [])], choices)}
            />
          </label>
          <Ignored entries={read.ignored} />
        </section>
      )}
      {read?.kind === 'choose' && (
        <ChooseStep
          read={read}
          onChoose={(candidate) => void run(files, choicesAfter(choices, read.choice, candidate))}
        />
      )}
      {read?.kind === 'ok' && <MessagePicker read={read} selected={selected} onSelect={select} />}
    </>
  );
}

function Ignored({ entries }: { entries: readonly IgnoredEntry[] }) {
  if (entries.length === 0) return null;
  return (
    <div className="text-sm">
      <p>Ignored:</p>
      <ul className="list-disc pl-5">
        {entries.map((e) => (
          <li key={e.source}>{ignoredLabel(e)}</li>
        ))}
      </ul>
    </div>
  );
}

function ChooseStep({
  read,
  onChoose,
}: {
  read: Extract<DirectoryRead, { kind: 'choose' }>;
  onChoose: (candidate: (typeof read.candidates)[number]) => void;
}) {
  const ids = useId();
  const [index, setIndex] = useState(0);
  const legend =
    read.choice === 'release' ? 'Choose the release' : `Choose the ${roleLabel(read.choice)}`;
  const picked = read.candidates[index];
  return (
    <div className="flex flex-col gap-2 text-sm">
      <fieldset className="flex flex-col gap-1">
        <legend className="font-medium">
          {legend}: {read.message}
        </legend>
        {read.candidates.map((c, i) => (
          <label key={`${c.source}-${c.release}`} className="flex items-center gap-2">
            <input
              type="radio"
              name={`${ids}-candidate`}
              value={String(i)}
              checked={index === i}
              onChange={() => setIndex(i)}
            />
            {read.choice === 'release'
              ? `${c.release} (${c.source})`
              : `${c.source} (${c.release})`}
          </label>
        ))}
      </fieldset>
      <div>
        <Button
          type="button"
          variant="secondary"
          disabled={picked === undefined}
          onClick={() => picked && onChoose(picked)}
        >
          Use this choice
        </Button>
      </div>
      <Ignored entries={read.ignored} />
    </div>
  );
}

function MessagePicker({
  read,
  selected,
  onSelect,
}: {
  read: Extract<DirectoryRead, { kind: 'ok' }>;
  selected: string | null;
  onSelect: (messageType: string) => void;
}) {
  const ids = useId();
  const [query, setQuery] = useState('');
  const messages = searchMessages(read.messages, query);
  const skipped = searchMessages(read.skipped, query);
  const notices = [serviceNotice(read.service), checksumNotice(read.checksums)].filter(
    (n): n is string => n !== null,
  );
  const searchId = `${ids}-search`;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>
        {read.label}: {read.messages.length} message{read.messages.length === 1 ? '' : 's'}
        {read.skipped.length > 0 ? `, ${read.skipped.length} skipped` : ''}.
      </p>
      {notices.map((n) => (
        <p key={n} className="text-fg-muted">
          {n}
        </p>
      ))}
      <Ignored entries={read.ignored} />
      <label htmlFor={searchId}>Search messages</label>
      <Input id={searchId} type="search" value={query} onChange={(e) => setQuery(e.target.value)} />
      <fieldset className="flex max-h-64 flex-col gap-1 overflow-y-auto">
        <legend className="font-medium">Message type</legend>
        {messages.length + skipped.length === 0 && <p>No message matches the search.</p>}
        {messages.map((m) => (
          <label key={m.messageType} className="flex items-center gap-2">
            <input
              type="radio"
              name={`${ids}-message`}
              value={m.messageType}
              checked={selected === m.messageType}
              onChange={() => onSelect(m.messageType)}
            />
            {m.type} {m.name}
          </label>
        ))}
        {skipped.map((m) => (
          <label key={m.messageType} className="flex items-center gap-2 text-fg-muted">
            <input type="radio" name={`${ids}-message`} value={m.messageType} disabled />
            {m.type} {m.name} (skipped: no file defines {list(m.segments)})
          </label>
        ))}
      </fieldset>
    </div>
  );
}
