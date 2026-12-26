import { AlertRulesScreen } from '../../../../../components/admin/alert-rules-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { AlertRulesQuery } from '../../../../../lib/alert-rule-documents';
import { serverQuery } from '../../../../../server/graphql';

export const metadata = { title: 'Alert rules' };

/** The tenant's alert rules; a webhook URL is never read back (REQ-CH-004). */
async function Rules({ tenant }: { tenant: string }) {
  const { alertRules } = await serverQuery(AlertRulesQuery, {}, { tenant });
  return <AlertRulesScreen rules={alertRules} />;
}

/** Alert rules (section 16, CR-042), under Admin. */
export default async function AlertRulesPage({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  return (
    <ScreenGate tenant={tenant} path={['admin', 'alert-rules']}>
      <Rules tenant={tenant} />
    </ScreenGate>
  );
}
