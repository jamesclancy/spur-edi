'use client';
import {
  Button,
  cn,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogRoot,
  DialogTitle,
  focusRing,
  RoleGate,
} from '@spur/ui';
import { useId, useState } from 'react';
import { SetTenantMcpPayloadAccessMutation } from '../../lib/admin-documents';
import { EXTRA_HELP } from '../../lib/help-links';
import { useConfigClient } from '../config/use-config-client';
import { HelpLink } from '../help-link';

/**
 * MCP payload access for the tenant (CR-094, REQ-WEB-016), for admins, beside the MFA policy.
 * Turning it on needs a confirmation that names the risk: document contents go to the
 * assistant's model provider. Turning it off takes effect at once, with no confirmation.
 */
export function TenantMcpPayloadSetting({ enabled }: { enabled: boolean }) {
  const id = useId();
  const { send, done } = useConfigClient();
  const [current, setCurrent] = useState(enabled);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (next: boolean) => {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const { setTenantMcpPayloadAccess: result } = await send(SetTenantMcpPayloadAccessMutation, {
        enabled: next,
      });
      if (result.errors.length > 0 || result.tenant === null || result.tenant === undefined) {
        setError(result.errors.map((e) => e.message).join('; ') || 'The change failed');
        return;
      }
      setCurrent(result.tenant.mcpPayloadAccess);
      setStatus(
        result.tenant.mcpPayloadAccess
          ? 'MCP payload access is now on'
          : 'MCP payload access is now off',
      );
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The change failed');
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };

  return (
    <RoleGate capability="manageUsers">
      <section aria-labelledby={`${id}-title`} className="mt-4 flex flex-col gap-2">
        <h2 id={`${id}-title`} className="text-lg font-semibold">
          AI assistant access
        </h2>
        <div className="flex items-center gap-2 text-sm">
          <input
            id={`${id}-mcp`}
            type="checkbox"
            checked={current}
            disabled={busy}
            aria-describedby={`${id}-hint`}
            onChange={(e) => {
              if (e.target.checked) setConfirming(true);
              else void save(false);
            }}
            className={cn(focusRing)}
          />
          <label htmlFor={`${id}-mcp`}>Allow MCP payload access for Operators and above</label>
        </div>
        <p id={`${id}-hint`} className="text-sm text-fg-muted">
          Off by default. When on, AI assistants connected through the MCP server can read document
          contents. Turning it off takes effect on the next request.{' '}
          <HelpLink target={EXTRA_HELP.mcpPayload} />
        </p>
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
        <DialogRoot open={confirming} onOpenChange={(open) => !busy && setConfirming(open)}>
          <DialogContent>
            <DialogTitle className="text-lg font-semibold">
              Send document contents to AI assistants?
            </DialogTitle>
            <DialogDescription className="mt-2 text-sm">
              Operators and above will be able to read document contents through the MCP server.
              Document contents can hold personal and commercial data. They will be sent to the
              assistant's model provider, outside this tenant's control. Every read is audited.
            </DialogDescription>
            <div className="mt-4 flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="secondary" disabled={busy}>
                  Cancel
                </Button>
              </DialogClose>
              <Button onClick={() => void save(true)} disabled={busy}>
                Turn on
              </Button>
            </div>
          </DialogContent>
        </DialogRoot>
      </section>
    </RoleGate>
  );
}
