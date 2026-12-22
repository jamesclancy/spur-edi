'use client';
import { Button } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useMemo } from 'react';
import type { ReferenceCodeListEntriesQuery as ReferenceCodeListEntriesQueryResult } from '../../gql/graphql';
import {
  GrammarEditorQuery,
  ReferenceCodeListEntriesQuery,
  ReferenceCodeListsQuery,
} from '../../lib/grammars/documents';
import {
  type CodeListMeanings,
  type CodeMeaning,
  codeListsUsed,
  meaningsOf,
  REFERENCE_CSS,
  referenceBody,
  referenceDocument,
  referenceFilename,
} from '../../lib/grammars/reference';
import {
  type ApiGrammarLayer,
  buildGrammarTree,
  chainOf,
  type GrammarTreeModel,
  resolveLayers,
} from '../../lib/grammars/tree';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

/** Saves the reference as one HTML file in the browser; nothing leaves the page. */
export function downloadHtml(html: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * Safety cap on pages read per code list (200 entries each, so 20,000 codes). A list cut by the
 * cap says so on the page and in the file.
 */
export const MAX_CODE_LIST_PAGES = 100;

/** Every entry of one code list, page by page through `pageInfo.endCursor`. */
export async function fetchCodeList(
  tenant: string,
  id: string,
  maxPages = MAX_CODE_LIST_PAGES,
): Promise<{ code: string; meanings: CodeListMeanings } | null> {
  const entries: CodeMeaning[] = [];
  let code: string | null = null;
  let after: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const variables: { id: string; after: string | null } = { id, after };
    const result: ReferenceCodeListEntriesQueryResult = await clientQuery(
      ReferenceCodeListEntriesQuery,
      tenant,
      variables,
    );
    const { codeList } = result;
    if (!codeList) return null;
    code = codeList.code;
    entries.push(...meaningsOf(codeList.entries.edges.map((e) => e.node)));
    const { hasNextPage, endCursor } = codeList.entries.pageInfo;
    if (!hasNextPage || !endCursor) return { code, meanings: { entries } };
    after = endCursor;
  }
  return code === null ? null : { code, meanings: { entries, truncated: true } };
}

/** Meanings for the code lists the grammar names; missing lists or failures just leave them out. */
export async function fetchCodeMeanings(
  tenant: string,
  wanted: readonly string[],
): Promise<Map<string, CodeListMeanings>> {
  const out = new Map<string, CodeListMeanings>();
  if (wanted.length === 0) return out;
  const { codeLists } = await clientQuery(ReferenceCodeListsQuery, tenant);
  const matches = codeLists.filter((l) => wanted.includes(l.code));
  const lists = await Promise.all(matches.map((l) => fetchCodeList(tenant, l.id)));
  for (const list of lists) if (list) out.set(list.code, list.meanings);
  return out;
}

/**
 * Reference page for one grammar version (WP-516, REQ-GRM-019), generated in the browser from the
 * saved grammar and its `extends` chain with the same model as the tree preview. Open to every
 * role that can view grammars (Q-151).
 */
export function GrammarReference({ id }: { id: string }) {
  const tenant = useTenant();
  const query = useQuery({
    queryKey: ['grammar', tenant, id],
    queryFn: () => clientQuery(GrammarEditorQuery, tenant, { id }),
  });
  const grammar = query.data?.grammar;
  const resolved = useMemo(
    () => (grammar ? resolveLayers(chainOf(grammar as ApiGrammarLayer)) : null),
    [grammar],
  );
  const tree: GrammarTreeModel | null = useMemo(
    () => (resolved?.ok ? buildGrammarTree(resolved) : null),
    [resolved],
  );
  const wanted = useMemo(() => (tree ? codeListsUsed(tree) : []), [tree]);
  const codes = useQuery({
    queryKey: ['reference-code-lists', tenant, wanted],
    queryFn: () => fetchCodeMeanings(tenant, wanted),
    enabled: tree !== null,
  });

  if (query.isPending) return <p>Loading grammar…</p>;
  if (query.isError)
    return <p role="alert">The grammar could not be loaded: {query.error.message}</p>;
  if (!grammar) {
    return (
      <>
        <h1 className="text-2xl font-semibold">Grammar not found</h1>
        <p className="mt-2">No grammar has the id {id}.</p>
      </>
    );
  }
  const back = (
    <Link href={`/t/${tenant}/config/grammars/${grammar.id}`} className="text-sm underline">
      Back to the grammar
    </Link>
  );
  if (!tree) {
    return (
      <>
        <h1 className="text-2xl font-semibold">Reference page unavailable</h1>
        <p role="status" className="mt-2">
          The structure cannot be resolved: {resolved && !resolved.ok ? resolved.message : ''}
        </p>
        {back}
      </>
    );
  }
  const options = { editype: grammar.editype.toLowerCase(), codeLists: codes.data };
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3 print:hidden">
        {back}
        <Button
          variant="secondary"
          disabled={codes.isPending}
          onClick={() => downloadHtml(referenceDocument(tree, options), referenceFilename(tree))}
        >
          Download
        </Button>
        <Button variant="secondary" onClick={() => window.print()}>
          Print
        </Button>
        {codes.isPending && <span className="text-sm">Loading code meanings…</span>}
      </div>
      {/* A static stylesheet from reference.ts. */}
      <style dangerouslySetInnerHTML={{ __html: REFERENCE_CSS }} />
      <div
        data-testid="grammar-reference"
        // Safe: referenceBody escapes every value and renders descriptions from the sanitised
        // Markdown model (REQ-GRM-015).
        dangerouslySetInnerHTML={{ __html: referenceBody(tree, options) }}
      />
    </>
  );
}
