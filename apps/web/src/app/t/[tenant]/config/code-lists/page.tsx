import { CodeListsScreen } from '../../../../../components/config/code-lists-screen';
import { scopedRefusal } from '../../../../../components/screen-placeholder';
import { showArchived } from '../../../../../lib/archive';
import { ConfigCodeListsQuery } from '../../../../../lib/code-list-documents';
import { serverQuery } from '../../../../../server/graphql';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Code lists' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) || undefined;

// SPEC-Q-147: every member sees the screen; below Developer it is read-only (AC10, section 15).
/** Code lists (section 14). `codeLists` takes no filter, so search applies to the list here. */
export default async function CodeListsPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const query = await searchParams;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout shows the not-authorized page
  const refused = await scopedRefusal(tenant, ['config', 'code-lists']);
  if (refused) return refused;
  const data = await serverQuery(
    ConfigCodeListsQuery,
    { includeArchived: showArchived(query) },
    { tenant },
  );
  const search = one(query.search)?.toLowerCase();
  const lists = data.codeLists.filter(
    (l) => !search || `${l.code} ${l.name}`.toLowerCase().includes(search),
  );
  return <CodeListsScreen lists={lists} />;
}
