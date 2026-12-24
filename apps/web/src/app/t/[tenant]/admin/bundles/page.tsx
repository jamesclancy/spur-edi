import { BundlesScreen } from '../../../../../components/admin/bundles-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { AdminBundlesQuery } from '../../../../../lib/admin-documents';
import { serverQuery } from '../../../../../server/graphql';

export const metadata = { title: 'Config bundles' };

/** Bundles without their download URLs; a link presigns one when followed (REQ-API-005). */
async function Bundles({ tenant }: { tenant: string }) {
  const { configBundles } = await serverQuery(AdminBundlesQuery, {}, { tenant });
  return <BundlesScreen bundles={configBundles} />;
}

/** Config bundles (section 14, Admin). */
export default async function BundlesPage({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  return (
    <ScreenGate tenant={tenant} path={['admin', 'bundles']}>
      <Bundles tenant={tenant} />
    </ScreenGate>
  );
}
