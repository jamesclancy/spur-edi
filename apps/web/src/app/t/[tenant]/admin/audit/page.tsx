import { AuditScreen } from '../../../../../components/admin/audit-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { auditFilterFrom } from '../../../../../lib/admin';
import { AuditEventsQuery } from '../../../../../lib/admin-documents';
import { serverQuery } from '../../../../../server/graphql';

export const metadata = { title: 'Audit log' };

type Props = {
  params: Promise<{ tenant: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

/** One server page of events for the URL's filters (REQ-WEB-005). */
async function Events({ tenant, search }: { tenant: string; search: URLSearchParams }) {
  const { auditEvents } = await serverQuery(
    AuditEventsQuery,
    { filter: auditFilterFrom(search), first: 50, after: search.get('after') || undefined },
    { tenant },
  );
  return (
    <AuditScreen
      page={{ rows: auditEvents.edges.map((e) => e.node), pageInfo: auditEvents.pageInfo }}
    />
  );
}

/** Audit log (section 14, Admin). */
export default async function AuditPage({ params, searchParams }: Props) {
  const { tenant } = await params;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    const v = Array.isArray(value) ? value[0] : value;
    if (v) search.set(key, v);
  }
  return (
    <ScreenGate tenant={tenant} path={['admin', 'audit']}>
      <Events tenant={tenant} search={search} />
    </ScreenGate>
  );
}
