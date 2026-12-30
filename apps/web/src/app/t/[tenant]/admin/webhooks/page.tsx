import { WebhooksScreen } from '../../../../../components/admin/webhooks-screen';
import { ScreenGate } from '../../../../../components/screen-placeholder';
import { WebhooksPageQuery } from '../../../../../lib/webhook-documents';
import { messageTypeOptions } from '../../../../../lib/webhooks';
import { serverQuery } from '../../../../../server/graphql';

export const metadata = { title: 'Webhooks' };

/** The tenant's subscriptions and picker choices; a URL or secret is never read back. */
async function Subscriptions({ tenant }: { tenant: string }) {
  const { webhookSubscriptions, partners, grammars } = await serverQuery(
    WebhooksPageQuery,
    {},
    { tenant },
  );
  return (
    <WebhooksScreen
      subscriptions={webhookSubscriptions}
      partners={partners.edges.map((e) => e.node)}
      messageTypes={messageTypeOptions(grammars)}
    />
  );
}

/** Event webhooks (CR-092, REQ-API-016), under Admin; the gate answers before any query. */
export default async function WebhooksPage({ params }: { params: Promise<{ tenant: string }> }) {
  const { tenant } = await params;
  return (
    <ScreenGate tenant={tenant} path={['admin', 'webhooks']}>
      <Subscriptions tenant={tenant} />
    </ScreenGate>
  );
}
