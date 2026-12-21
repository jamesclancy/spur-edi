'use client';
import { Button, cn, focusRing, RoleGate, StatusBadge, Time, useCan } from '@spur/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { type ReactNode, useState } from 'react';
import {
  ackLabel,
  asIso,
  type ConfigScreen,
  configHref,
  kindLabel,
  nodeTitle,
  STAGE_LABEL,
  STATUS_LABEL,
  statusTone,
  type TraceNode,
  traceHref,
} from '../../lib/trace';
import { ArtifactDownloadQuery, ArtifactTreeQuery } from '../../lib/trace-query';
import { clientQuery } from '../client-graphql';
import { useTenant } from '../providers';

const link = cn('rounded underline', focusRing);

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-fg-muted">{label}</dt>
      <dd className="break-all">{children ?? '–'}</dd>
    </>
  );
}

/** A config item name, linked for roles that can open config screens (REQ-WEB-004). */
function ConfigLink({
  screen,
  item,
}: {
  screen: ConfigScreen;
  item: { id: string; code: string; name: string } | null;
}) {
  const tenant = useTenant();
  const canOpen = useCan('editConfig');
  if (!item) return <>–</>;
  const text = `${item.name} (${item.code})`;
  return canOpen ? (
    <Link className={link} href={configHref(tenant, screen, item.id)}>
      {text}
    </Link>
  ) : (
    text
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

/** Every Artifact field of the selected node, its error, links and role-gated actions (AC2). */
export function NodeDetails({ node, currentId }: { node: TraceNode; currentId: string }) {
  const tenant = useTenant();
  const mv = node.mappingVersion;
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
          <ConfigLink screen="partners" item={node.fromPartner} />
        </Row>
        <Row label="To partner">
          <ConfigLink screen="partners" item={node.toPartner} />
        </Row>
        <Row label="Business ref">{node.businessRef}</Row>
        <Row label="Control ref">{node.controlRef}</Row>
        <Row label="Route">
          <ConfigLink screen="routes" item={node.route} />
        </Row>
        <Row label="Channel">
          <ConfigLink screen="channels" item={node.channel} />
        </Row>
        <Row label="Mapping version">
          {mv ? (
            <ConfigLink
              screen="mappings"
              item={{ id: mv.id, code: mv.status.toLowerCase(), name: `Version ${mv.version}` }}
            />
          ) : null}
        </Row>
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
      {node.error && (
        <section
          aria-labelledby="node-error-h"
          className="rounded border border-danger p-2 text-sm"
        >
          <h3 id="node-error-h" className="font-semibold text-danger">
            Error <code>{node.error.code}</code>
          </h3>
          <p>{node.error.message}</p>
          {node.error.help && <p className="text-fg-muted">{node.error.help}</p>}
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
