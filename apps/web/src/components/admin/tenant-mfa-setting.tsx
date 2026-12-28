'use client';
import { Button, cn, focusRing, RoleGate } from '@spur/ui';
import { useId, useState } from 'react';
import { SetTenantMfaRequiredMutation } from '../../lib/admin-documents';
import { useConfigClient } from '../config/use-config-client';

/**
 * The tenant's MFA requirement (CR-041, REQ-SEC-002), for admins. Turning it on needs a session
 * that used MFA; the API's refusal comes back as a message (the lock-out guard).
 */
export function TenantMfaSetting({ required }: { required: boolean }) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [checked, setChecked] = useState(required);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const { setTenantMfaRequired: result } = await send(SetTenantMfaRequiredMutation, {
        required: checked,
      });
      if (result.errors.length > 0 || result.tenant === null || result.tenant === undefined) {
        setError(result.errors.map((e) => e.message).join('; ') || 'The change failed');
        return;
      }
      setStatus(
        result.tenant.mfaRequired
          ? 'The tenant now requires multi-factor sign-in'
          : 'The tenant no longer requires multi-factor sign-in',
      );
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The change failed');
    } finally {
      setBusy(false);
    }
  };
  return (
    <RoleGate capability="manageUsers">
      <section aria-labelledby={`${id}-title`} className="mt-4 flex flex-col gap-2">
        <h2 id={`${id}-title`} className="text-lg font-semibold">
          Sign-in security
        </h2>
        <div className="flex items-center gap-2 text-sm">
          <input
            id={`${id}-mfa`}
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
            className={cn(focusRing)}
          />
          <label htmlFor={`${id}-mfa`}>
            Require multi-factor sign-in for every user of this tenant
          </label>
        </div>
        <p className="text-sm text-fg-muted">
          Users without it see a page asking them to turn it on. API keys are not affected. To turn
          it on, sign in with multi-factor authentication yourself.
        </p>
        <div>
          <Button onClick={save} disabled={busy || checked === required}>
            Save
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        )}
        {status && (
          <p role="status" className="text-sm">
            {status}
          </p>
        )}
      </section>
    </RoleGate>
  );
}
