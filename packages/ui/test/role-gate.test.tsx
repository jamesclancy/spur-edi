import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { RoleGate, RoleProvider, useCan, useRole } from '../src/role-gate.tsx';
import { CAPABILITIES, type Capability, can, ROLES, type Role } from '../src/roles.ts';

afterEach(cleanup);

// Section 15 role matrix, row by row: which roles have each capability.
const MATRIX: Record<string, { caps: Capability[]; roles: Role[] }> = {
  'view dashboards, lists, traces, metadata': { caps: ['view'], roles: [...ROLES] },
  'download payloads, view trees': {
    caps: ['downloadPayload', 'viewTree'],
    roles: ['ADMIN', 'DEVELOPER', 'OPERATOR'],
  },
  'retry, reprocess, resend, discard, run route': {
    caps: ['retry', 'reprocess', 'resend', 'discard', 'runRoute'],
    roles: ['ADMIN', 'DEVELOPER', 'OPERATOR'],
  },
  'edit partners, channels, routes, rules': { caps: ['editConfig'], roles: ['ADMIN', 'DEVELOPER'] },
  'edit grammars, mappings, code lists; publish': {
    caps: ['editGrammar', 'editMapping', 'editCodeList', 'publish'],
    roles: ['ADMIN', 'DEVELOPER'],
  },
  'set channel secrets': { caps: ['setChannelSecret'], roles: ['ADMIN'] },
  'reset counters': { caps: ['resetCounter'], roles: ['ADMIN'] },
  'users, roles, API keys': { caps: ['manageUsers', 'manageApiKeys'], roles: ['ADMIN'] },
  'apply config bundles': { caps: ['applyBundle'], roles: ['ADMIN'] },
  // REQ-SCR-011: publishing a mapping while cases fail needs an admin's recorded reason.
  'override failing mapping tests on publish': { caps: ['overridePublish'], roles: ['ADMIN'] },
};

describe('REQ-WEB-004 section 15 role matrix', () => {
  it('REQ-WEB-004 every capability is covered by the matrix rows', () => {
    const covered = Object.values(MATRIX).flatMap((row) => row.caps);
    expect(covered.sort()).toEqual(Object.keys(CAPABILITIES).sort());
  });

  for (const [row, { caps, roles }] of Object.entries(MATRIX)) {
    for (const role of ROLES) {
      it(`REQ-WEB-004 ${role} ${roles.includes(role) ? 'can' : 'cannot'} ${row}`, () => {
        for (const cap of caps) expect(can(role, cap)).toBe(roles.includes(role));
      });
    }
  }

  it('REQ-WEB-004 no role means no capability', () => {
    expect(can(null, 'view')).toBe(false);
  });
});

function Probe({ capability }: { capability: Capability }) {
  return (
    <span>
      {useRole() ?? 'none'}:{String(useCan(capability))}
    </span>
  );
}

describe('REQ-WEB-004 RoleGate', () => {
  it('REQ-WEB-004 RoleGate hides a control the role cannot use', () => {
    render(
      <RoleProvider value="OPERATOR">
        <RoleGate capability="resetCounter">
          <button type="button">Reset counter</button>
        </RoleGate>
        <RoleGate capability="retry">
          <button type="button">Retry</button>
        </RoleGate>
      </RoleProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Reset counter' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' }).disabled).toBe(false);
  });

  it('REQ-WEB-004 RoleGate disables a control in disable mode', () => {
    render(
      <RoleProvider value="VIEWER">
        <RoleGate capability="resend" mode="disable">
          <button type="button">Resend</button>
        </RoleGate>
      </RoleProvider>,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Resend' }).disabled).toBe(true);
  });

  it('REQ-WEB-004 useCan reads the role from RoleProvider', () => {
    render(
      <RoleProvider value="DEVELOPER">
        <Probe capability="publish" />
        <Probe capability="applyBundle" />
      </RoleProvider>,
    );
    expect(screen.getByText('DEVELOPER:true')).toBeDefined();
    expect(screen.getByText('DEVELOPER:false')).toBeDefined();
  });
});
