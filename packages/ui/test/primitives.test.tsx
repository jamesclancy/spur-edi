import { cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { cn } from '../src/cn.ts';
import {
  Button,
  DialogContent,
  DialogRoot,
  DialogTitle,
  DialogTrigger,
  DropdownContent,
  DropdownItem,
  DropdownRoot,
  DropdownTrigger,
  Input,
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
  SelectValue,
  SimpleTooltip,
  TabsContent,
  TabsList,
  TabsRoot,
  TabsTrigger,
  ToastProvider,
  ToastRoot,
  ToastTitle,
  ToastViewport,
  TooltipProvider,
} from '../src/primitives.tsx';

afterEach(cleanup);

describe('REQ-WEB-007 accessible primitives', () => {
  it('REQ-WEB-007 button and input carry a visible focus ring', () => {
    render(
      <>
        <Button variant="danger">Delete</Button>
        <Input aria-label="Name" />
      </>,
    );
    expect(screen.getByRole('button', { name: 'Delete' }).className).toContain(
      'focus-visible:outline-2',
    );
    expect(screen.getByRole('textbox', { name: 'Name' }).className).toContain(
      'focus-visible:outline-2',
    );
    expect(cn('px-2', 'px-4')).toBe('px-4');
  });

  it('REQ-WEB-007 dialog opens with a title from the keyboard', async () => {
    render(
      <DialogRoot>
        <DialogTrigger>Open</DialogTrigger>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Confirm</DialogTitle>
        </DialogContent>
      </DialogRoot>,
    );
    screen.getByRole('button', { name: 'Open' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog', { name: 'Confirm' })).toBeDefined();
  });

  it('REQ-WEB-007 dropdown menu opens and lists items', async () => {
    render(
      <DropdownRoot>
        <DropdownTrigger>Menu</DropdownTrigger>
        <DropdownContent>
          <DropdownItem>First</DropdownItem>
        </DropdownContent>
      </DropdownRoot>,
    );
    screen.getByRole('button', { name: 'Menu' }).focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('menuitem', { name: 'First' })).toBeDefined();
  });

  it('REQ-WEB-007 tabs, select, toast and tooltip render', () => {
    render(
      <TooltipProvider>
        <ToastProvider>
          <TabsRoot defaultValue="a">
            <TabsList aria-label="Views">
              <TabsTrigger value="a">Tree</TabsTrigger>
              <TabsTrigger value="b">Raw</TabsTrigger>
            </TabsList>
            <TabsContent value="a">Tree view</TabsContent>
          </TabsRoot>
          <SelectRoot defaultValue="x" defaultOpen>
            <SelectTrigger aria-label="Kind">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="x">Inbound</SelectItem>
            </SelectContent>
          </SelectRoot>
          <SimpleTooltip content="Help">
            <button type="button">?</button>
          </SimpleTooltip>
          <ToastRoot open>
            <ToastTitle>Saved</ToastTitle>
          </ToastRoot>
          <ToastViewport />
        </ToastProvider>
      </TooltipProvider>,
    );
    expect(
      screen.getByRole('tab', { name: 'Tree', hidden: true }).getAttribute('aria-selected'),
    ).toBe('true');
    expect(screen.getByText('Tree view')).toBeDefined();
    expect(screen.getAllByText('Inbound').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Saved').length).toBeGreaterThan(0);
  });
});
