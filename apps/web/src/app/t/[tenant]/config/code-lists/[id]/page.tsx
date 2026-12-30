import { CodeListItem } from '../../../../../../components/config/code-lists-screen';
import { ItemNotFound } from '../../../../../../components/config/item-not-found';
import { scopedRefusal } from '../../../../../../components/screen-placeholder';
import { ConfigCodeListQuery } from '../../../../../../lib/code-list-documents';
import { entryValues } from '../../../../../../lib/code-lists';
import { serverQuery } from '../../../../../../server/graphql';
import { membershipFor } from '../../../membership';

export const metadata = { title: 'Code list' };

type Props = {
  params: Promise<{ tenant: string; id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

// SPEC-Q-147: every member sees the list; below Developer it is read-only (Q-151).
/** One code list (Q-140) with a server page of its entries; search and cursor live in the URL. */
export default async function CodeListPage({ params, searchParams }: Props) {
  const { tenant, id } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'code-lists']);
  if (refused) return refused;
  const data = await serverQuery(
    ConfigCodeListQuery,
    { id, search: one(query.search), first: 50, after: one(query.after) },
    { tenant },
  );
  const list = data.codeList;
  if (!list) {
    return (
      <ItemNotFound
        what="Code list"
        listHref={`/t/${encodeURIComponent(tenant)}/config/code-lists`}
      />
    );
  }
  const { entries, ...rest } = list;
  return (
    <CodeListItem
      list={rest}
      entries={entries.edges.map(({ node }) => ({
        key: node.key,
        values: entryValues(node.values),
      }))}
      pageInfo={entries.pageInfo}
    />
  );
}
