'use client';
import { DialogContent, DialogDescription, DialogRoot, DialogTitle } from '@spur/ui';
import type { ReactNode } from 'react';

/** A modal for one config form; Radix traps focus and Escape closes it (REQ-WEB-007). */
export function ConfigDialog({
  title,
  description,
  open,
  onOpenChange,
  children,
}: {
  title: string;
  description?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
        <DialogTitle className="mb-1 text-lg font-semibold">{title}</DialogTitle>
        <DialogDescription className={description ? 'mb-4 text-sm text-fg-muted' : 'sr-only'}>
          {description ?? title}
        </DialogDescription>
        {children}
      </DialogContent>
    </DialogRoot>
  );
}
