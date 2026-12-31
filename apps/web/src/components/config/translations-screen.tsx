'use client';
import { Button, cn, focusRing, RoleGate, SchemaForm, useCan } from '@spur/ui';
import Link from 'next/link';
import { useState } from 'react';
import type { ResolveTranslationQuery as Resolution } from '../../gql/graphql';
import { formErrors } from '../../lib/config-forms';
import { configItemHref } from '../../lib/config-paths';
import { EDITYPES, editypeLabel, type RoutingChoices } from '../../lib/routing-forms';
import { ResolveTranslationQuery, UpsertTranslationRuleMutation } from '../../lib/rule-documents';
import {
  type RuleRow,
  resolveInput,
  ruleFormSchema,
  ruleFormValues,
  ruleInput,
  ruleLabel,
  ruleParties,
  testerFormSchema,
} from '../../lib/rule-forms';
import { useTenant } from '../providers';
import { UrlDataTable } from '../url-data-table';
import { ArchiveActions, ArchivedBadge, ShowArchivedToggle } from './archive-controls';
import { ConfigDialog } from './config-dialog';
import { useConfigClient } from './use-config-client';

export interface TranslationsScreenProps {
  rules: RuleRow[];
  choices: RoutingChoices;
}

const ruleTitle = (rule: RuleRow | undefined, canEdit: boolean) =>
  rule
    ? `${canEdit ? 'Edit' : 'View'} rule ${rule.fromEditype} ${rule.fromMessageType}`
    : 'New translation rule';

/** Translation rules with the which-rule-fires tester (section 14, REQ-PRT-011). */
export function TranslationsScreen({ rules, choices }: TranslationsScreenProps) {
  const tenant = useTenant();
  const canEdit = useCan('editConfig');
  const [dialog, setDialog] = useState<{ rule?: RuleRow } | null>(null);
  const close = () => setDialog(null);
  const mapping = (id: string) => choices.mappings.find((m) => m.id === id)?.label ?? id;
  const version = (id?: string) => choices.mappingVersions.find((v) => v.id === id)?.label ?? '';
  return (
    <>
      <h1 className="text-2xl font-semibold">Translations</h1>
      <UrlDataTable<RuleRow>
        caption="Translation rules"
        rows={rules}
        pageInfo={{ hasNextPage: false }}
        filters={[
          {
            id: 'editype',
            label: 'From editype',
            options: EDITYPES.map((e) => ({ value: e, label: editypeLabel(e) })),
          },
          { id: 'messageType', label: 'Message type' },
          {
            id: 'active',
            label: 'Active',
            options: [
              { value: 'true', label: 'Active' },
              { value: 'false', label: 'Inactive' },
            ],
          },
        ]}
        toolbar={
          <>
            <RoleGate capability="editConfig">
              <Button onClick={() => setDialog({})}>New rule</Button>
            </RoleGate>
            <ShowArchivedToggle />
          </>
        }
        columns={[
          {
            id: 'message',
            header: 'Message',
            cell: ({ row }) => (
              <>
                <Link
                  className={cn('underline', focusRing)}
                  href={configItemHref(tenant, 'rule', row.original.id)}
                >
                  {row.original.fromEditype} {row.original.fromMessageType}
                </Link>
                <ArchivedBadge archivedAt={row.original.archivedAt} />
              </>
            ),
          },
          { accessorKey: 'alt', header: 'Alt', enableSorting: false },
          {
            id: 'parties',
            header: 'Partners',
            cell: ({ row }) => ruleParties(row.original, choices),
          },
          { id: 'mapping', header: 'Mapping', cell: ({ row }) => mapping(row.original.mapping.id) },
          {
            id: 'pinned',
            header: 'Pinned version',
            cell: ({ row }) => version(row.original.pinnedVersion?.id) || 'Current',
          },
          { accessorKey: 'priority', header: 'Priority', enableSorting: false },
          {
            id: 'active',
            header: 'Active',
            cell: ({ row }) => (row.original.active ? 'Active' : 'Inactive'),
          },
          {
            id: 'actions',
            header: 'Actions',
            cell: ({ row }) => (
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  aria-label={`${canEdit ? 'Edit' : 'View'} ${ruleLabel(row.original, choices)}`}
                  onClick={() => setDialog({ rule: row.original })}
                >
                  {canEdit ? 'Edit' : 'View'}
                </Button>
                <ArchiveActions
                  kind="TRANSLATION_RULE"
                  id={row.original.id}
                  label={ruleLabel(row.original, choices)}
                  archivedAt={row.original.archivedAt}
                />
              </div>
            ),
          },
        ]}
      />
      <RoleGate capability="editConfig">
        <RuleTester choices={choices} />
      </RoleGate>
      {dialog && (
        <ConfigDialog title={ruleTitle(dialog.rule, canEdit)} open onOpenChange={close}>
          <RuleForm rule={dialog.rule} choices={choices} onSaved={close} />
        </ConfigDialog>
      )}
    </>
  );
}

/**
 * The rule form of the list dialog and the item page. An `AMBIGUOUS_TRANSLATION` error names
 * `priority` and shows on that field.
 */
export function RuleForm({
  rule,
  choices,
  onSaved,
}: {
  rule?: RuleRow;
  choices: RoutingChoices;
  onSaved?: () => void;
}) {
  const canEdit = useCan('editConfig');
  const { send, done } = useConfigClient();
  return (
    <SchemaForm
      schema={ruleFormSchema(choices)}
      label={ruleTitle(rule, canEdit)}
      value={rule ? ruleFormValues(rule, choices) : undefined}
      readOnly={!canEdit}
      onSubmit={async (values) => {
        const input = ruleInput(values, choices, rule?.id);
        const result = await send(UpsertTranslationRuleMutation, { input });
        const errors = formErrors(result.upsertTranslationRule.errors);
        if (errors.length === 0) {
          done();
          onSaved?.();
        }
        return errors;
      }}
    />
  );
}

type Result = Resolution['resolveTranslation'];

/** Which rule fires for the given inputs: the winner, its score and every candidate (REQ-PRT-011). */
export function RuleTester({ choices }: { choices: RoutingChoices }) {
  const { send } = useConfigClient();
  const [result, setResult] = useState<Result | null>(null);
  const cell = 'px-2 py-1';
  return (
    <section aria-labelledby="rule-tester-heading" className="mt-8 flex flex-col gap-3">
      <h2 id="rule-tester-heading" className="text-lg font-semibold">
        Which rule fires
      </h2>
      <SchemaForm
        schema={testerFormSchema(choices)}
        label="Which rule fires"
        submitLabel="Find rule"
        onSubmit={async (values) => {
          const data = await send(ResolveTranslationQuery, {
            input: resolveInput(values, choices),
          });
          setResult(data.resolveTranslation);
          return [];
        }}
      />
      <div aria-live="polite" className="flex flex-col gap-2 text-sm">
        {result &&
          (result.rule ? (
            <p>
              Winning rule: {ruleLabel(result.rule, choices)}, score {result.score}
            </p>
          ) : (
            <p>No rule fires{result.errorCode ? ` (${result.errorCode})` : ''}.</p>
          ))}
        {result && result.candidates.length > 0 && (
          <table className="w-full border-collapse">
            <caption className="text-left font-medium">Candidates</caption>
            <thead>
              <tr className="border-b border-border text-left">
                <th scope="col" className={cell}>
                  Rule
                </th>
                <th scope="col" className={cell}>
                  Score
                </th>
                <th scope="col" className={cell}>
                  Fires
                </th>
              </tr>
            </thead>
            <tbody>
              {result.candidates.map((c) => (
                <tr key={c.rule.id} className="border-b border-border">
                  <td className={cell}>{ruleLabel(c.rule, choices)}</td>
                  <td className={cell}>{c.score}</td>
                  <td className={cell}>{c.rule.id === result.rule?.id ? 'Winner' : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

/** The translation rule item page (Q-140). */
export function RuleItem({ rule, choices }: { rule: RuleRow; choices: RoutingChoices }) {
  return (
    <div className="flex flex-col gap-6">
      <h1 className="text-2xl font-semibold">
        Translation rule {rule.fromEditype} {rule.fromMessageType}
        <ArchivedBadge archivedAt={rule.archivedAt} />
      </h1>
      <p className="text-sm text-fg-muted">{ruleLabel(rule, choices)}</p>
      <div>
        <ArchiveActions
          kind="TRANSLATION_RULE"
          id={rule.id}
          label={ruleLabel(rule, choices)}
          archivedAt={rule.archivedAt}
        />
      </div>
      <RuleForm rule={rule} choices={choices} />
    </div>
  );
}
