'use client';
import { Time } from '@spur/ui';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import type { ReactNode } from 'react';
import {
  bucketFor,
  bucketWindow,
  type DrillKey,
  drillHref,
  listHref,
  windowFrom,
} from '../lib/artifact-filter';
import { DashboardQuery } from '../lib/monitoring-queries';
import { systemClock } from '../server/clock';
import { clientQuery } from './client-graphql';
import { LoadError, refreshOptions, TimeRangeSelect } from './monitoring';
import { useScoped, useTenant } from './providers';
import { REJECTED_PREFIX } from './rejected-files';

/**
 * The Errors screen param a code drill-down sets. `ACK_REJECTED` files sit in the "Rejected by
 * partner" section, which reads its own prefixed `code` (REQ-ACK-003, WP-507b).
 */
const codeDrill = (code: string): Record<string, string> =>
  code === 'ACK_REJECTED' ? { [`${REJECTED_PREFIX}code`]: code } : { code };

const TOTALS: { key: DrillKey; label: string }[] = [
  { key: 'filesReceived', label: 'Files received' },
  { key: 'documents', label: 'Documents' },
  { key: 'filesSent', label: 'Files sent' },
  { key: 'errors', label: 'Errors' },
  { key: 'ackOverdue', label: 'Overdue acknowledgements' },
];
const SERIES = TOTALS.filter((t) => t.key !== 'ackOverdue') as {
  key: Exclude<DrillKey, 'ackOverdue'>;
  label: string;
}[];

const th = 'px-2 py-1.5 text-left font-medium';
const td = 'px-2 py-1.5';

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = `dash-${title.replaceAll(' ', '-').toLowerCase()}`;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-lg font-semibold">
        {title}
      </h2>
      {children}
    </section>
  );
}

/**
 * Volumes, errors, overdue acknowledgements, channel health and recent runs (section 14). Every
 * count links to the list whose filter reproduces it, over the same window. Per-partner volumes
 * are left out: `Stats` has no partner breakdown (Q-078).
 */
export function DashboardScreen() {
  const tenant = useTenant();
  const scoped = useScoped();
  const params = useSearchParams();
  const key = params.toString();
  const query = useQuery({
    queryKey: ['Dashboard', tenant, key, scoped],
    queryFn: async () => {
      const window = windowFrom(new URLSearchParams(key), systemClock.now());
      const bucket = bucketFor(window);
      return {
        window,
        data: await clientQuery(DashboardQuery, tenant, { ...window, bucket, scoped }),
      };
    },
    ...refreshOptions,
  });
  const window = query.data?.window;
  const data = query.data?.data;
  const bucket = window ? bucketFor(window) : 'HOUR';
  return (
    <div className="mt-4 flex flex-col gap-6">
      <TimeRangeSelect />
      <LoadError error={query.error} />
      {query.isPending && <p className="text-sm text-fg-muted">Loading…</p>}
      {data && window && (
        <>
          <Section title="Totals">
            <dl className="grid grid-cols-2 gap-3 md:grid-cols-5">
              {TOTALS.map((t) => (
                <div key={t.key} className="rounded-md border border-border bg-surface p-3">
                  <dt className="text-sm text-fg-muted">{t.label}</dt>
                  <dd className="text-2xl font-semibold">
                    <Link className="underline" href={drillHref(tenant, t.key, window)}>
                      {data.stats.totals[t.key]}
                    </Link>
                  </dd>
                </div>
              ))}
            </dl>
          </Section>
          <Section title="Errors by code">
            {data.stats.errorsByCode.length === 0 ? (
              <p className="text-sm text-fg-muted">No errors in this range.</p>
            ) : (
              <ul className="flex flex-wrap gap-2 text-sm">
                {data.stats.errorsByCode.map((c) => (
                  <li key={c.key}>
                    <Link
                      className="inline-block min-h-6 px-1 py-0.5 underline"
                      href={listHref(tenant, 'errors', { ...window, ...codeDrill(c.key) })}
                    >
                      {c.key}: {c.count}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          {/* REQ-SEC-015, Q-1041: channels and runs answer FORBIDDEN to a scoped member. */}
          {data.channels && (
            <Section title="Channel health">
              <table className="w-full text-sm">
                <caption className="sr-only">Channel health</caption>
                <thead>
                  <tr className="border-b border-border">
                    <th scope="col" className={th}>
                      Channel
                    </th>
                    <th scope="col" className={th}>
                      Direction
                    </th>
                    <th scope="col" className={th}>
                      Active
                    </th>
                    <th scope="col" className={th}>
                      Last success
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.channels.map((c) => (
                    <tr key={c.id} className="border-b border-border">
                      <td className={td}>
                        <Link
                          className="underline"
                          href={listHref(tenant, c.direction === 'IN' ? 'inbound' : 'outbound', {
                            ...window,
                            channelId: c.id,
                          })}
                        >
                          {c.code}
                        </Link>{' '}
                        {c.name}
                      </td>
                      <td className={td}>{c.direction}</td>
                      <td className={td}>{c.active ? 'Yes' : 'No'}</td>
                      <td className={td}>
                        {c.lastSuccessAt ? <Time value={c.lastSuccessAt} /> : 'Never'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Section>
          )}
          {data.runs && (
            <Section title="Latest runs">
              <table className="w-full text-sm">
                <caption className="sr-only">Latest runs</caption>
                <thead>
                  <tr className="border-b border-border">
                    {['Started', 'Trigger', 'Status', 'Route', 'Pending', 'OK', 'Error'].map(
                      (h) => (
                        <th key={h} scope="col" className={th}>
                          {h}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {data.runs.edges.map(({ node: r }) => (
                    <tr key={r.id} className="border-b border-border">
                      <td className={td}>
                        <Time value={r.startedAt} />
                      </td>
                      <td className={td}>{r.trigger}</td>
                      <td className={td}>{r.status}</td>
                      <td className={td}>{r.route?.code ?? '—'}</td>
                      <td className={td}>{r.counts.pending}</td>
                      <td className={td}>{r.counts.ok}</td>
                      <td className={td}>{r.counts.error}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <Link className="text-sm underline" href={`/t/${tenant}/runs`}>
                All runs
              </Link>
            </Section>
          )}
          <Section title={bucket === 'HOUR' ? 'By hour' : 'By day'}>
            <table className="w-full text-sm">
              <caption className="sr-only">Volumes over time</caption>
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className={th}>
                    From
                  </th>
                  {SERIES.map((s) => (
                    <th key={s.key} scope="col" className={th}>
                      {s.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.stats.series.map((p) => (
                  <tr key={p.at} className="border-b border-border">
                    <td className={td}>
                      <Time value={p.at} />
                    </td>
                    {SERIES.map((s) => (
                      <td key={s.key} className={td}>
                        <Link
                          className="underline"
                          href={drillHref(tenant, s.key, bucketWindow(p.at, bucket))}
                        >
                          {p[s.key]}
                        </Link>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>
        </>
      )}
    </div>
  );
}
