import { notFound } from 'next/navigation';
import { TraceView } from '../../../../../components/trace/trace-view';
import { GraphQLRequestError } from '../../../../../lib/graphql';
import { TraceQuery } from '../../../../../lib/trace-query';
import { serverQuery } from '../../../../../server/graphql';
import { membershipFor } from '../../membership';

export const metadata = { title: 'Trace' };

type Props = { params: Promise<{ tenant: string; artifactId: string }> };

/**
 * Trace screen (section 14, WP-508). Reads `trace`, which comes from the tracking store, so it
 * shows current state even while the lists lag (REQ-API-011). Every role may view it.
 */
export default async function TracePage({ params }: Props) {
  const { tenant, artifactId } = await params;
  const { membership } = await membershipFor(tenant);
  if (!membership) return null; // the tenant layout already shows the not-authorized page
  const id = decodeURIComponent(artifactId);
  const data = await serverQuery(
    TraceQuery,
    { artifactId: id, scoped: membership.scope != null },
    { tenant },
  ).catch((error: unknown) => {
    if (error instanceof GraphQLRequestError && error.code === 'NOT_FOUND') notFound();
    throw error;
  });
  return <TraceView tenant={tenant} artifactId={id} trace={data.trace} />;
}
