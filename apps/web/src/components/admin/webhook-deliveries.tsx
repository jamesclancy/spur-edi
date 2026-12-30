'use client';
import { cn, focusRing, Time } from '@spur/ui';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useId } from 'react';
import type { WebhookDeliveriesQuery } from '../../gql/graphql';
import { scopedParams, withScopedParams } from '../../lib/scoped-params';
import { WebhookDeliveriesQuery as DeliveriesDocument } from '../../lib/webhook-documents';
import {
  DELIVERY_OUTCOMES,
  deliveriesWithOutcome,
  VERIFY_EXAMPLE,
  type WebhookRow,
} from '../../lib/webhooks';
import { clientQuery } from '../client-graphql';
import { LoadError, optionsOf, PAGE_SIZE, refreshOptions } from '../monitoring';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';

type DeliveryRow = WebhookDeliveriesQuery['webhookDeliveries']['edges'][number]['node'];

/** The delivery log keeps its subscription, cursor and outcome under `log.` params. */
const PREFIX = 'log.';

/**
 * One subscription's delivery log, newest first (REQ-API-016), polled while the tab is visible
 * (REQ-WEB-006) so a test event's row appears after the next poll.
 */
export function WebhookDeliveryLog({ subscriptions }: { subscriptions: WebhookRow[] }) {
  const id = useId();
  const tenant = useTenant();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const view = scopedParams(params, PREFIX);
  const chosen = subscriptions.find((s) => s.id === view.get('sub')) ?? subscriptions[0];
  const after = view.get('after');
  const query = useQuery({
    queryKey: ['WebhookDeliveries', tenant, chosen?.id, after],
    queryFn: () =>
      clientQuery(DeliveriesDocument, tenant, {
        subscriptionId: chosen?.id ?? '',
        first: PAGE_SIZE,
        after,
      }),
    enabled: chosen !== undefined,
    placeholderData: keepPreviousData,
    ...refreshOptions,
  });
  if (!chosen) return null;
  const rows = deliveriesWithOutcome(
    query.data?.webhookDeliveries.edges.map((e) => e.node) ?? [],
    view.get('outcome'),
  );
  const choose = (subscription: string) => {
    const next = withScopedParams(params, PREFIX, new URLSearchParams({ sub: subscription }));
    router.push(`${pathname}?${next}`);
  };
  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-3">
      <h2 id={`${id}-heading`} className="text-lg font-semibold">
        Delivery log
      </h2>
      <p className="text-sm text-fg-muted">
        Every delivery attempt of the last 7 days, newest first. The outcome filter applies to the
        page shown.
      </p>
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor={`${id}-sub`}>Subscription</label>
        <select
          id={`${id}-sub`}
          value={chosen.id}
          onChange={(e) => choose(e.target.value)}
          className={cn('w-fit rounded-md border border-border bg-bg px-2 py-1', focusRing)}
        >
          {subscriptions.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <LoadError error={query.error} />
      <UrlDataTable<DeliveryRow>
        prefix={PREFIX}
        caption={`Deliveries of ${chosen.name}`}
        rows={rows}
        pageInfo={query.data?.webhookDeliveries.pageInfo ?? { hasNextPage: false }}
        filters={[{ id: 'outcome', label: 'Outcome', options: optionsOf(DELIVERY_OUTCOMES) }]}
        columns={[
          { id: 'at', header: 'Time', cell: ({ row }) => <Time value={row.original.at} /> },
          { id: 'attempt', header: 'Attempt', cell: ({ row }) => row.original.attempt },
          { id: 'events', header: 'Events', cell: ({ row }) => row.original.events },
          { id: 'status', header: 'HTTP status', cell: ({ row }) => row.original.status ?? '—' },
          { id: 'outcome', header: 'Outcome', cell: ({ row }) => row.original.outcome },
          { id: 'error', header: 'Error', cell: ({ row }) => row.original.error ?? '—' },
        ]}
      />
    </section>
  );
}

/** WP-814 deliverable 4: how a receiver checks a request, written from Q-962. */
export function VerifySignatureHelp() {
  const id = useId();
  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-2 rounded-md border border-border p-4 text-sm"
    >
      <h2 id={`${id}-heading`} className="text-lg font-semibold">
        Verify a signature
      </h2>
      <p>
        Each request carries <code>Spur-Webhook-Id</code> (the delivery id),{' '}
        <code>Spur-Webhook-Timestamp</code> (Unix seconds) and <code>Spur-Webhook-Signature</code>:{' '}
        <code>v1=</code> and the hex HMAC-SHA256 of <code>id.timestamp.body</code>, keyed with the
        signing secret shown once after rotation.
      </p>
      <ul className="list-disc pl-5">
        <li>Compute the HMAC over the raw body bytes, before parsing the JSON.</li>
        <li>
          After a rotation the old secret keeps signing for 24 hours, and the header carries two{' '}
          <code>v1=</code> values separated by a comma: accept the request if either matches.
        </li>
        <li>Reject timestamps more than 5 minutes away from your clock, to stop replays.</li>
        <li>
          Delivery is at least once and may be out of order: use the delivery id to ignore repeats.
        </li>
      </ul>
      <section
        aria-label="TypeScript example"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable regions must be focusable
        tabIndex={0}
        className={cn('overflow-x-auto rounded-md bg-muted p-3', focusRing)}
      >
        <pre className="font-mono text-xs">
          <code>{VERIFY_EXAMPLE}</code>
        </pre>
      </section>
    </section>
  );
}
