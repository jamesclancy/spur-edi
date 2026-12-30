'use client';
import { Button, Input, StatusBadge } from '@spur/ui';
import { useEffect, useId, useState } from 'react';
import type { MembershipScopeInput, Role } from '../../gql/graphql';
import { ConfigMemberPickerQuery } from '../../lib/config-documents';
import { useConfigClient } from '../config/use-config-client';

// Partner scope of a member or an invitation (WP-808, REQ-SEC-015, CR-090, Q-966): partners and
// partner groups, for Operators and Viewers only. The API enforces every rule shown here.

/** A partner or partner group as the editor lists it. */
export interface ScopeOption {
  id: string;
  code: string;
  name: string;
}

/** The chosen partners and groups; both empty means the whole tenant. */
export interface ScopeValue {
  partners: ScopeOption[];
  groups: ScopeOption[];
}

export const EMPTY_SCOPE: ScopeValue = { partners: [], groups: [] };

/** Roles a scoped membership may hold (Q-966): Admins and Developers cover the whole tenant. */
export const SCOPED_ROLES: ReadonlySet<Role> = new Set<Role>(['OPERATOR', 'VIEWER']);

export const SCOPE_ROLE_NOTE = 'Scoped members cannot hold Admin or Developer.';

/** True when the value names at least one partner or group. */
export const scopeIsSet = (value: ScopeValue): boolean =>
  value.partners.length > 0 || value.groups.length > 0;

/** The mutation argument for a value; null (the whole tenant) when it names nothing. */
export function scopeInput(value: ScopeValue): MembershipScopeInput | null {
  if (!scopeIsSet(value)) return null;
  return {
    partnerIds: value.partners.map((p) => p.id),
    partnerGroupIds: value.groups.map((g) => g.id),
  };
}

/** A scope as the API returns it (`MembershipScope`), as an editor value. */
export function scopeValueOf(
  scope: { partners: ScopeOption[]; partnerGroups: ScopeOption[] } | null | undefined,
): ScopeValue {
  return scope ? { partners: scope.partners, groups: scope.partnerGroups } : EMPTY_SCOPE;
}

const labelOf = (o: ScopeOption) => `${o.name} (${o.code})`;

/** "Scoped" with the partners and groups, or "Whole tenant", for the members and invitations lists. */
export function ScopeSummary({
  scope,
}: {
  scope: { partners: ScopeOption[]; partnerGroups: ScopeOption[] } | null | undefined;
}) {
  if (!scope) return <span className="text-fg-muted">Whole tenant</span>;
  const names = [
    ...scope.partners.map(labelOf),
    ...scope.partnerGroups.map((g) => `group ${labelOf(g)}`),
  ];
  return (
    <span className="flex flex-wrap items-center gap-1">
      <StatusBadge tone="info">Scoped</StatusBadge>
      {/* Q-1042: the lists can be empty, e.g. when every partner of the scope was deleted. */}
      <span className="text-sm">{names.length > 0 ? names.join(', ') : 'no partners'}</span>
    </span>
  );
}

/** Partners whose code or name contains the text, searched on the server (REQ-API-007). */
function usePartnerSearch(text: string) {
  const { send } = useConfigClient();
  const [found, setFound] = useState<{ partners: ScopeOption[]; state: string }>({
    partners: [],
    state: '',
  });
  const term = text.trim();
  useEffect(() => {
    if (term === '') {
      setFound({ partners: [], state: '' });
      return;
    }
    let current = true;
    setFound((f) => ({ ...f, state: 'Searching partners…' }));
    const timer = setTimeout(() => {
      send(ConfigMemberPickerQuery, { search: term }).then(
        ({ partners }) => {
          if (!current) return;
          const list = partners.edges.map((e) => e.node);
          const more = partners.pageInfo.hasNextPage ? ', more exist: refine the search' : '';
          setFound({
            partners: list,
            state: `${list.length === 0 ? 'No' : list.length} partners found${more}.`,
          });
        },
        () => current && setFound({ partners: [], state: 'Partners could not be loaded.' }),
      );
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [term, send]);
  return found;
}

/**
 * Picks partners (searched on the server) and partner groups (filtered in the browser) for a
 * scope, with the note that scoped members cannot hold Admin or Developer (deliverable 3).
 */
export function ScopeEditor({
  value,
  onChange,
  groups,
}: {
  value: ScopeValue;
  onChange(next: ScopeValue): void;
  /** Every partner group of the tenant. */
  groups: ScopeOption[];
}) {
  const id = useId();
  const [partnerText, setPartnerText] = useState('');
  const [groupText, setGroupText] = useState('');
  const search = usePartnerSearch(partnerText);
  const chosen = new Set(value.partners.map((p) => p.id));
  const offered = search.partners.filter((p) => !chosen.has(p.id));
  const chosenGroups = new Set(value.groups.map((g) => g.id));
  const filter = groupText.trim().toLowerCase();
  const shownGroups = groups.filter(
    (g) =>
      chosenGroups.has(g.id) ||
      filter === '' ||
      g.code.toLowerCase().includes(filter) ||
      g.name.toLowerCase().includes(filter),
  );
  const toggleGroup = (group: ScopeOption, on: boolean) =>
    onChange({
      ...value,
      groups: on ? [...value.groups, group] : value.groups.filter((g) => g.id !== group.id),
    });
  return (
    <fieldset className="flex flex-col gap-3 text-sm" aria-describedby={`${id}-note`}>
      <legend className="font-medium">Partner scope</legend>
      <p id={`${id}-note`} className="text-fg-muted">
        Leave empty for the whole tenant. A scoped member sees and acts on the documents of these
        partners only, and of the partners in these groups. {SCOPE_ROLE_NOTE}
      </p>
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">Partners</h3>
        {value.partners.length === 0 ? (
          <p className="text-fg-muted">No partners chosen.</p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {value.partners.map((p) => (
              <li key={p.id} className="flex items-center gap-1">
                <span>{labelOf(p)}</span>
                <Button
                  type="button"
                  variant="secondary"
                  aria-label={`Remove partner ${labelOf(p)}`}
                  onClick={() =>
                    onChange({ ...value, partners: value.partners.filter((x) => x.id !== p.id) })
                  }
                >
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        )}
        <label htmlFor={`${id}-partner`}>Search partners</label>
        <Input
          id={`${id}-partner`}
          type="search"
          autoComplete="off"
          value={partnerText}
          onChange={(e) => setPartnerText(e.target.value)}
        />
        <p aria-live="polite" className="text-xs text-fg-muted">
          {search.state}
        </p>
        {offered.length > 0 && (
          <ul aria-label="Partners found" className="flex flex-col gap-1">
            {offered.map((p) => (
              <li key={p.id}>
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => onChange({ ...value, partners: [...value.partners, p] })}
                >
                  Add partner {labelOf(p)}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex flex-col gap-1">
        <h3 className="font-medium">Partner groups</h3>
        {groups.length === 0 ? (
          <p className="text-fg-muted">The tenant has no partner groups.</p>
        ) : (
          <>
            <label htmlFor={`${id}-group`}>Filter groups</label>
            <Input
              id={`${id}-group`}
              type="search"
              autoComplete="off"
              value={groupText}
              onChange={(e) => setGroupText(e.target.value)}
            />
            <ul className="flex flex-col gap-1">
              {shownGroups.map((g) => (
                <li key={g.id}>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={chosenGroups.has(g.id)}
                      onChange={(e) => toggleGroup(g, e.target.checked)}
                    />
                    {labelOf(g)}
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </fieldset>
  );
}
