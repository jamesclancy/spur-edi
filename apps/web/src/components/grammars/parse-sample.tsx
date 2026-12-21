'use client';
import { Button, cn, focusRing } from '@spur/ui';
import { useMutation } from '@tanstack/react-query';
import { type FormEvent, useId } from 'react';
import type { ParseSampleMutation as ParseSampleResult } from '../../gql/graphql';
import { CreateSampleUploadMutation, ParseSampleMutation } from '../../lib/grammars/documents';
import { parseUploadedSample } from '../../lib/grammars/sample';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

export type ParseIssue = ParseSampleResult['parseSample']['issues'][number];

const COLUMNS = ['Code', 'Severity', 'Message', 'Record', 'Path', 'Field', 'Line', 'Byte offset'];

/**
 * Parse sample (REQ-GRM-004, REQ-API-005): uploads a file through `createUpload(SAMPLE)` and its
 * presigned PUT, parses it with the saved draft, and lists every issue field the result carries.
 */
export function ParseSample({
  grammarId,
  onSelectIssue,
}: {
  grammarId: string;
  onSelectIssue: (issue: ParseIssue) => void;
}) {
  const tenant = useTenant();
  const inputId = useId();
  const run = useMutation({
    mutationFn: (file: File) =>
      parseUploadedSample({
        grammarId,
        file,
        filename: file.name,
        createUpload: async (filename) =>
          (await clientQuery(CreateSampleUploadMutation, tenant, { filename })).createUpload,
        put: (url, init) => fetch(url, init),
        parseSample: async (id, uploadKey) =>
          (await clientQuery(ParseSampleMutation, tenant, { grammarId: id, uploadKey }))
            .parseSample,
      }),
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const file = new FormData(event.currentTarget).get('sample');
    if (file instanceof File && file.size > 0) run.mutate(file);
  };
  const result = run.data;
  return (
    <section aria-labelledby={`${inputId}-h`} className="flex flex-col gap-2">
      <h2 id={`${inputId}-h`} className="text-lg font-semibold">
        Parse sample
      </h2>
      <p className="text-sm text-fg-muted">Parses the file with the saved draft.</p>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col text-sm">
          <label htmlFor={inputId}>Sample file</label>
          <input id={inputId} name="sample" type="file" className={cn('text-sm', focusRing)} />
        </div>
        <Button type="submit" variant="secondary" disabled={run.isPending}>
          {run.isPending ? 'Parsing…' : 'Upload and parse'}
        </Button>
      </form>
      {run.isError && <p role="alert">The sample could not be parsed: {run.error.message}</p>}
      {result && (
        <div className="flex flex-col gap-2" aria-live="polite">
          <p>
            {result.ok ? 'Parsed' : 'Parsed with errors'}: {result.documents} document
            {result.documents === 1 ? '' : 's'}, {result.issues.length} issue
            {result.issues.length === 1 ? '' : 's'}.
          </p>
          {result.issues.length > 0 && (
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">Parse issues</caption>
              <thead>
                <tr className="border-b border-border text-left">
                  {COLUMNS.map((c) => (
                    <th key={c} scope="col" className="px-2 py-1 font-medium">
                      {c}
                    </th>
                  ))}
                  <th scope="col" className="px-2 py-1 font-medium">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {result.issues.map((issue, i) => (
                  <tr key={i} className="border-b border-border">
                    <td className="px-2 py-1 font-mono">{issue.code}</td>
                    <td className="px-2 py-1">{issue.severity.toLowerCase()}</td>
                    <td className="px-2 py-1">{issue.message}</td>
                    <td className="px-2 py-1 font-mono">{issue.recordId ?? ''}</td>
                    <td className="px-2 py-1 font-mono">{issue.path ?? ''}</td>
                    <td className="px-2 py-1 font-mono">{issue.fieldAddr ?? ''}</td>
                    <td className="px-2 py-1">{issue.line ?? ''}</td>
                    <td className="px-2 py-1">{issue.byteOffset ?? ''}</td>
                    <td className="px-2 py-1">
                      <Button variant="ghost" onClick={() => onSelectIssue(issue)}>
                        Show in tree
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {result.tree != null && (
            <details>
              <summary className={cn('cursor-pointer rounded', focusRing)}>Parsed tree</summary>
              <pre className="max-h-96 overflow-auto rounded bg-muted p-2 text-xs">
                {JSON.stringify(result.tree, null, 2)}
              </pre>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
