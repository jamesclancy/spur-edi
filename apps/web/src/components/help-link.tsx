import { cn, focusRing } from '@spur/ui';
import { type HelpTarget, helpHref } from '../lib/help-links';

export interface HelpLinkProps {
  target: HelpTarget;
  /** The visible text; the accessible name starts with it (SC 2.5.3). */
  text?: string;
  className?: string;
}

/**
 * A link to the guide page that explains what is on screen (WP-910). Its accessible name says
 * where it goes. It opens in the same tab, so the browser's own "open in new tab" stays the
 * user's choice; every role sees it, since the guide needs no permission (REQ-WEB-004).
 */
export function HelpLink({ target, text = 'Help', className }: HelpLinkProps) {
  return (
    <a
      href={helpHref(target)}
      aria-label={`${text}: ${target.label} in the user guide`}
      className={cn('rounded text-sm underline', focusRing, className)}
    >
      {text}
    </a>
  );
}
