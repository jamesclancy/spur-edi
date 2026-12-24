import { ApiKeysScreen } from '../../../../../components/admin/api-keys-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { AdminApiKeysQuery } from '../../../../../lib/admin-documents';
import { serverQuery } from '../../../../../server/graphql';

export const metadata = { title: 'API keys' };

/** The tenant's API keys; the list never carries a secret (REQ-SEC-005). */
async function Keys({ tenant }: { tenant: string }) {
  const { apiKeys } = await serverQuery(AdminApiKeysQuery, {}, { tenant });
  return <ApiKeysScreen keys={apiKeys} />;
}

/** API keys (section 14 Users and keys, Admin). */
export default async function ApiKeysPage({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  return (
    <ScreenGate tenant={tenant} path={['admin', 'api-keys']}>
      <Keys tenant={tenant} />
    </ScreenGate>
  );
}
