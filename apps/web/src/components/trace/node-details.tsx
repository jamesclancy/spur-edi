'use client';
import { Button, cn, focusRing, RoleGate, StatusBadge, Time } from '@spur/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import { type ConfigItemKind, configItemHref, mappingVersionHref } from '../../lib/config-paths';
import { errorHelp } from '../../lib/help-links';
import {
  ackLabel,
  asIso,
  kindLabel,
  type NodePartners,
  nodeTitle,
  STAGE_LABEL,
  STATUS_LABEL,
  statusTone,
  type TraceNode,
  traceHref,
} from '../../lib/trace';
import { ArtifactDownloadQuery, ArtifactTreeQuery } from '../../lib/trace-query';
import { clientQuery } from '../client-graphql';
import { HelpLink } from '../help-link';
import { PayloadViewer } from '../payload/payload-viewer';
import { useScoped, useTenant } from '../providers';

const link = cn('rounded underline', focusRing);

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-fg-muted">{label}</dt>
      <dd className="break-all">{children ?? '–'}</dd>
    </>
  );
}

/** A config item name linked to its own path; config screens open for every role (Q-151). */
function ConfigLink({
  kind,
  item,
}: {
  kind: ConfigItemKind;
  item: { id: string; code: string; name: string } | null;
}) {
  const tenant = useTenant();
  if (!item) return <>–</>;
  return (
    <Link className={link} href={configItemHref(tenant, kind, item.id)}>
      {`${item.name} (${item.code})`}
    </Link>
  );
}

type Side = 'from' | 'to';

/**
 * A partner row: the node's own partner, or for the received file the partners derived from its
 * documents (Q-1047), linked the same way and marked as derived.
 */
function PartnerCell({
  node,
  side,
  partners,
}: {
  node: TraceNode;
  side: Side;
  partners?: NodePartners;
}) {
  if (partners?.kind === 'several') return <>Several partners</>;
  if (partners?.kind === 'derived') {
    return (
      <>
        <ConfigLink kind="partner" item={partners[side]} />{' '}
        <span className="text-fg-muted">(from its documents)</span>
      </>
    );
  }
  const own = side === 'from' ? node.fromPartner : node.toPartner;
  return <ConfigLink kind="partner" item={partners?.kind === 'none' ? null : own} />;
}

/** A mapping version linked to the Mapping studio at that version (CR-020). */
function MappingVersionLink({ mv }: { mv: NonNullable<TraceNode['mappingVersion']> }) {
  const tenant = useTenant();
  return (
    <Link className={link} href={mappingVersionHref(tenant, mv.mapping.id, mv.version)}>
      {`${mv.mapping.name} version ${mv.version} (${mv.status.toLowerCase()})`}
    </Link>
  );
}

function DownloadButton({ id }: { id: string }) {
  const tenant = useTenant();
  const download = useMutation({
    mutationFn: () => clientQuery(ArtifactDownloadQuery, tenant, { id }),
    onSuccess: (data) => {
      if (data.artifact) window.location.assign(data.artifact.downloadUrl);
    },
  });
  return (
    <Button variant="secondary" onClick={() => download.mutate()} disabled={download.isPending}>
      Download
    </Button>
  );
}

function TreeView({ id }: { id: string }) {
  const tenant = useTenant();
  const [open, setOpen] = useState(false);
  const tree = useQuery({
    queryKey: ['artifact-tree', tenant, id],
    queryFn: () => clientQuery(ArtifactTreeQuery, tenant, { id }),
    enabled: open,
  });
  return (
    <div className="flex flex-col gap-1">
      <Button variant="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? 'Hide tree' : 'Show tree'}
      </Button>
      {open && (
        <pre
          data-testid="document-tree"
          className="max-h-64 overflow-auto rounded bg-muted p-2 text-xs"
        >
          {tree.isPending
            ? 'Loading…'
            : tree.isError
              ? `Could not load the tree: ${tree.error.message}`
              : JSON.stringify(tree.data?.artifact?.tree ?? null, null, 2)}
        </pre>
      )}
    </div>
  );
}

/**
 * Every Artifact field of the selected node, its error, links and role-gated actions (AC2).
 * `rootPartners` is given for the received file (WP-843, Q-1047).
 */
export function NodeDetails({
  node,
  currentId,
  rootPartners,
}: {
  node: TraceNode;
  currentId: string;
  rootPartners?: NodePartners;
}) {
  const tenant = useTenant();
  const scoped = useScoped();
  const mv = node.mappingVersion;
  // The node the payload viewer is open for; selecting another node closes it.
  const [viewing, setViewing] = useState<string | null>(null);
  const open = viewing === node.id;
  return (
    <section
      aria-labelledby="node-details-h"
      data-testid="node-details"
      className="flex flex-col gap-3 rounded-md border border-border bg-surface p-3"
    >
      <h2 id="node-details-h" className="text-lg font-semibold break-all">
        {nodeTitle(node)}
      </h2>
      <div className="flex flex-wrap gap-2">
        {node.id !== currentId && (
          <Link className={cn(link, 'text-sm')} href={traceHref(tenant, node.id)}>
            Open trace of this artifact
          </Link>
        )}
        <RoleGate capability="downloadPayload">
          <DownloadButton id={node.id} />
        </RoleGate>
        <RoleGate capability="downloadPayload">
          <Button
            variant="secondary"
            aria-expanded={open}
            onClick={() => setViewing(open ? null : node.id)}
          >
            {open ? 'Hide payload' : 'View payload'}
          </Button>
        </RoleGate>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
        <Row label="Id">{node.id}</Row>
        <Row label="Kind">{kindLabel(node)}</Row>
        <Row label="Stage">{STAGE_LABEL[node.stage]}</Row>
        <Row label="Status">
          <StatusBadge tone={statusTone(node.status)}>{STATUS_LABEL[node.status]}</StatusBadge>
        </Row>
        <Row label="EDI type">{node.editype}</Row>
        <Row label="Message type">{node.messageType}</Row>
        <Row label="Test">{node.test ? 'Yes' : 'No'}</Row>
        <Row label="Filename">{node.filename}</Row>
        <Row label="Size">{node.byteSize == null ? null : `${node.byteSize} bytes`}</Row>
        <Row label="From partner">
          <PartnerCell node={node} side="from" partners={rootPartners} />
        </Row>
        <Row label="To partner">
          <PartnerCell node={node} side="to" partners={rootPartners} />
        </Row>
        <Row label="Business ref">{node.businessRef}</Row>
        <Row label="Control ref">{node.controlRef}</Row>
        {/* REQ-SEC-015, Q-1041: a scoped member reads no route, channel or mapping. */}
        {!scoped && (
          <>
            <Row label="Route">
              <ConfigLink kind="route" item={node.route ?? null} />
            </Row>
            <Row label="Channel">
              <ConfigLink kind="channel" item={node.channel ?? null} />
            </Row>
            <Row label="Mapping version">{mv ? <MappingVersionLink mv={mv} /> : null}</Row>
          </>
        )}
        <Row label="Run">{`${node.run.id} (${node.run.trigger.toLowerCase()}, ${node.run.status.toLowerCase()})`}</Row>
        {ackLabel(node) && <Row label="Ack state">{ackLabel(node)}</Row>}
        {node.ackDueAt != null && (
          <Row label="Ack due">
            <Time value={asIso(node.ackDueAt)} />
          </Row>
        )}
        <Row label="Created">
          <Time value={asIso(node.createdAt)} />
        </Row>
        <Row label="Updated">
          <Time value={asIso(node.updatedAt)} />
        </Row>
      </dl>
      {open && (
        <RoleGate capability="downloadPayload">
          <PayloadViewer
            key={node.id}
            artifactId={node.id}
            name={nodeTitle(node)}
            editype={node.editype}
            isDocument={node.kind === 'DOCUMENT'}
          />
        </RoleGate>
      )}
      {node.error && (
        <section
          aria-labelledby="node-error-h"
          className="rounded border border-danger p-2 text-sm"
        >
          <h3 id="node-error-h" className="font-semibold text-danger">
            Error <code>{node.error.code}</code>
          </h3>
          <p>{node.error.message}</p>
          {node.error.help && (
            <p className="text-fg-muted">
              {node.error.help} <HelpLink target={errorHelp(node.error.code)} />
            </p>
          )}
          <p className="text-xs text-fg-muted">
            {node.error.severity.toLowerCase()},{' '}
            {node.error.retryable ? 'retryable' : 'not retryable'}
          </p>
        </section>
      )}
      {node.kind === 'DOCUMENT' && (
        <RoleGate capability="viewTree">
          <TreeView key={node.id} id={node.id} />
        </RoleGate>
      )}
    </section>
  );
}
