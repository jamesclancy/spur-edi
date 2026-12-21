'use client';
import { Dialog, DropdownMenu, Select, Tabs, Toast, Tooltip } from 'radix-ui';
import type { ComponentProps, ReactNode } from 'react';
import { cn } from './cn.ts';

/** Visible focus ring shared by every interactive primitive (REQ-WEB-007, WCAG 2.4.7). */
export const focusRing =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

const buttonVariants = {
  primary: 'bg-accent text-accent-fg hover:bg-accent/90',
  secondary: 'border border-border bg-surface text-fg hover:bg-muted',
  ghost: 'text-fg hover:bg-muted',
  danger: 'bg-danger text-danger-fg hover:bg-danger/90',
} as const;

export interface ButtonProps extends ComponentProps<'button'> {
  variant?: keyof typeof buttonVariants;
}

export function Button({ variant = 'primary', className, type = 'button', ...props }: ButtonProps) {
  return (
    <button
      type={type}
      className={cn(
        'inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-60',
        focusRing,
        buttonVariants[variant],
        className,
      )}
      {...props}
    />
  );
}

export function Input({ className, ...props }: ComponentProps<'input'>) {
  return (
    <input
      className={cn(
        'rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg placeholder:text-fg-muted',
        focusRing,
        className,
      )}
      {...props}
    />
  );
}

const panel = 'rounded-md border border-border bg-surface text-fg shadow-lg';
const item = cn(
  'flex cursor-default items-center rounded px-2 py-1.5 text-sm outline-none data-[highlighted]:bg-muted',
);

export const DialogRoot = Dialog.Root;
export const DialogTrigger = Dialog.Trigger;
export const DialogClose = Dialog.Close;
export const DialogTitle = Dialog.Title;
export const DialogDescription = Dialog.Description;
export function DialogContent({ className, ...props }: ComponentProps<typeof Dialog.Content>) {
  return (
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 bg-black/50" />
      <Dialog.Content
        className={cn(
          panel,
          'fixed top-1/2 left-1/2 w-full max-w-lg -translate-1/2 p-6',
          className,
        )}
        {...props}
      />
    </Dialog.Portal>
  );
}

export const DropdownRoot = DropdownMenu.Root;
export const DropdownTrigger = DropdownMenu.Trigger;
export const DropdownLabel = DropdownMenu.Label;
export function DropdownContent({
  className,
  ...props
}: ComponentProps<typeof DropdownMenu.Content>) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        sideOffset={4}
        className={cn(panel, 'min-w-48 p-1', className)}
        {...props}
      />
    </DropdownMenu.Portal>
  );
}
export function DropdownItem({ className, ...props }: ComponentProps<typeof DropdownMenu.Item>) {
  return <DropdownMenu.Item className={cn(item, className)} {...props} />;
}

export const SelectRoot = Select.Root;
export const SelectValue = Select.Value;
export function SelectTrigger({
  className,
  children,
  ...props
}: ComponentProps<typeof Select.Trigger>) {
  return (
    <Select.Trigger
      className={cn(
        'inline-flex items-center gap-2 rounded-md border border-border bg-surface px-2 py-1 text-sm',
        focusRing,
        className,
      )}
      {...props}
    >
      {children}
      <Select.Icon aria-hidden>▾</Select.Icon>
    </Select.Trigger>
  );
}
export function SelectContent({
  className,
  children,
  ...props
}: ComponentProps<typeof Select.Content>) {
  return (
    <Select.Portal>
      <Select.Content className={cn(panel, 'p-1', className)} {...props}>
        <Select.Viewport>{children}</Select.Viewport>
      </Select.Content>
    </Select.Portal>
  );
}
export function SelectItem({ className, children, ...props }: ComponentProps<typeof Select.Item>) {
  return (
    <Select.Item className={cn(item, className)} {...props}>
      <Select.ItemText>{children}</Select.ItemText>
    </Select.Item>
  );
}

export const TabsRoot = Tabs.Root;
export const TabsContent = Tabs.Content;
export function TabsList({ className, ...props }: ComponentProps<typeof Tabs.List>) {
  return <Tabs.List className={cn('flex gap-1 border-b border-border', className)} {...props} />;
}
export function TabsTrigger({ className, ...props }: ComponentProps<typeof Tabs.Trigger>) {
  return (
    <Tabs.Trigger
      className={cn(
        'px-3 py-1.5 text-sm text-fg-muted data-[state=active]:border-b-2 data-[state=active]:border-accent data-[state=active]:text-fg',
        focusRing,
        className,
      )}
      {...props}
    />
  );
}

export const ToastProvider = Toast.Provider;
export const ToastTitle = Toast.Title;
export const ToastDescription = Toast.Description;
export function ToastViewport({ className, ...props }: ComponentProps<typeof Toast.Viewport>) {
  return (
    <Toast.Viewport
      className={cn('fixed right-4 bottom-4 flex w-80 flex-col gap-2', className)}
      {...props}
    />
  );
}
export function ToastRoot({ className, ...props }: ComponentProps<typeof Toast.Root>) {
  return <Toast.Root className={cn(panel, 'p-3', className)} {...props} />;
}

export const TooltipProvider = Tooltip.Provider;
export function SimpleTooltip({ content, children }: { content: string; children: ReactNode }) {
  return (
    <Tooltip.Root>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content sideOffset={4} className={cn(panel, 'px-2 py-1 text-xs')}>
          {content}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
