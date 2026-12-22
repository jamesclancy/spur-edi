'use client';
import { Button, cn, focusRing } from '@spur/ui';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useEffect, useId, useRef } from 'react';
import { CreateSampleUploadMutation, ParseSampleMutation } from '../../lib/grammars/documents';
import { parseUploadedSample } from '../../lib/grammars/sample';
import type { SideGrammar } from '../../lib/mappings/docs';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';
import { DataTreeView } from './data-tree';

/** The file the input pane should show: a selected case's input, by its presigned URL. */
export interface CaseInput {
  caseId: string;
  name: string;
  /** Null when the case has no input file. */
  url: string | null;
}

/**
 * Input pane (section 14, CR-027): the selected case's input file fetched through
 * `inputDownloadUrl`, staged with `createUpload(SAMPLE)` and parsed with `parseSample` against
 * the mapping's from grammar, or a sample uploaded here. Developer and up (parse is hidden below).
 */
export function InputPane({
  grammarId,
  grammar,
  caseInput,
  canParse,
  filesProblem = null,
  onRetryFiles,
}: {
  grammarId: string | null;
  grammar: SideGrammar | undefined;
  caseInput: CaseInput | null;
  canParse: boolean;
  /** Set when the case's download URLs could not be loaded. */
  filesProblem?: string | null;
  /** Asks for the case's download URLs again (they are presigned for 5 minutes only). */
  onRetryFiles?: () => void;
}) {
  const tenant = useTenant();
  const fileId = useId();
  const parse = useMutation({
    mutationFn: async (input: { file: Blob | string; filename: string; source: string }) => {
      if (!grammarId) throw new Error('the mapping has no from grammar to parse with');
      let file = input.file;
      if (typeof file === 'string') {
        const response = await fetch(file);
        if (!response.ok) {
          throw new Error(`the input file could not be downloaded (HTTP ${response.status})`);
        }
        file = await response.blob();
      }
      const { filename } = input;
      return parseUploadedSample({
        grammarId,
        file,
        filename,
        createUpload: async (name) =>
          (await clientQuery(CreateSampleUploadMutation, tenant, { filename: name })).createUpload,
        put: (url, init) => fetch(url, init),
        parseSample: async (id, uploadKey) =>
          (await clientQuery(ParseSampleMutation, tenant, { grammarId: id, uploadKey }))
            .parseSample,
      });
    },
  });
  const { mutate } = parse;
  const last = useRef<string | null>(null);

  useEffect(() => {
    if (!canParse || !caseInput?.url || !grammarId) return;
    const key = `${caseInput.caseId} ${caseInput.url}`;
    if (last.current === key) return;
    last.current = key;
    mutate({ file: caseInput.url, filename: 'input', source: caseInput.name });
  }, [canParse, caseInput, grammarId, mutate]);

  const upload = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const file = new FormData(event.currentTarget).get('sample');
    if (file instanceof File && file.size > 0) {
      last.current = null;
      mutate({ file, filename: file.name, source: file.name });
    }
  };

  // "Try again" after a failure: fresh URLs when they failed, else the same case parsed again.
  const retry = () => {
    parse.reset();
    if (filesProblem || !caseInput?.url) {
      // New URLs arrive through `caseInput`, and the effect above parses them.
      last.current = null;
      onRetryFiles?.();
      return;
    }
    last.current = `${caseInput.caseId} ${caseInput.url}`;
    mutate({ file: caseInput.url, filename: 'input', source: caseInput.name });
  };
  const source = parse.variables?.source;
  const result = parse.data;
  return (
    <div className="flex flex-col gap-2 text-sm">
      {!canParse ? (
        <p>Your role cannot parse input files.</p>
      ) : (
        <form onSubmit={upload} className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col">
            <label htmlFor={fileId}>Sample file</label>
            <input id={fileId} name="sample" type="file" className={cn('text-sm', focusRing)} />
          </div>
          <Button type="submit" variant="secondary" disabled={parse.isPending || !grammarId}>
            Upload and parse
          </Button>
        </form>
      )}
      {canParse && caseInput && !caseInput.url && <p>{caseInput.name} has no input file.</p>}
      <div aria-live="polite">
        {parse.isPending && <p>Parsing the input…</p>}
        {filesProblem && (
          <p role="status" data-testid="case-files-problem">
            {filesProblem}
          </p>
        )}
        {parse.isError && <p role="status">The input could not be parsed: {parse.error.message}</p>}
        {(filesProblem || (parse.isError && caseInput && source === caseInput.name)) && (
          <Button variant="secondary" className="mt-1" onClick={retry}>
            Try again
          </Button>
        )}
        {result && (
          <p>
            Input from {source}: {result.ok ? 'parsed' : 'parsed with errors'},{' '}
            {result.issues.length} issue{result.issues.length === 1 ? '' : 's'}.
          </p>
        )}
      </div>
      {result && result.tree != null && (
        <DataTreeView value={result.tree} grammar={grammar} label="Input tree" />
      )}
    </div>
  );
}
