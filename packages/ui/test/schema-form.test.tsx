import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fieldNameFor,
  fromFormValue,
  humanize,
  type JsonSchema,
  kindOf,
  secretFieldsSchema,
  toFormValue,
} from '../src/json-schema.ts';
import { SchemaForm } from '../src/schema-form.tsx';

afterEach(cleanup);

// Shaped like Zod 4 `toJSONSchema(schema, { io: 'input' })` output for a channel type.
const settings: JsonSchema = {
  type: 'object',
  properties: {
    host: { type: 'string', minLength: 1, maxLength: 255, description: 'Server name' },
    port: { type: 'integer', minimum: 1, maximum: 65535, default: 22 },
    passive: { type: 'boolean' },
    rename: { type: 'boolean', default: true },
    mode: { type: 'string', enum: ['binary', 'ascii'] },
    hostKeys: { type: 'array', minItems: 1, items: { type: 'string', pattern: '^SHA256:' } },
    include: {
      type: 'object',
      properties: { kind: { enum: ['glob', 'regex'] }, pattern: { type: 'string' } },
      required: ['kind', 'pattern'],
    },
    auth: {
      default: { kind: 'none' },
      oneOf: [
        { type: 'object', properties: { kind: { const: 'none' } }, required: ['kind'] },
        {
          type: 'object',
          properties: { kind: { const: 'oauth' }, url: { type: 'string', format: 'uri' } },
          required: ['kind', 'url'],
        },
      ],
    },
    headers: {
      type: 'object',
      propertyNames: { pattern: '^[A-Za-z-]+$' },
      additionalProperties: { type: 'string' },
    },
    routes: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    extra: { anyOf: [{ type: 'string' }, { type: 'number' }] },
  },
  required: ['host', 'hostKeys'],
};

function renderForm(props: Partial<Parameters<typeof SchemaForm>[0]> = {}) {
  const onSubmit = vi.fn().mockResolvedValue([]);
  render(<SchemaForm schema={settings} label="Settings" onSubmit={onSubmit} {...props} />);
  return onSubmit;
}

describe('REQ-WEB-009 SchemaForm', () => {
  it('REQ-WEB-009 renders strings, numbers, booleans, enums, objects, arrays and help text', () => {
    renderForm();
    expect(screen.getByLabelText(/^Host/)).toHaveProperty('type', 'text');
    expect(screen.getByLabelText(/^Port/)).toHaveProperty('type', 'number');
    expect(screen.getByLabelText('Rename')).toHaveProperty('type', 'checkbox');
    expect(screen.getByLabelText('Passive').tagName).toBe('SELECT');
    expect(screen.getByLabelText('Mode').tagName).toBe('SELECT');
    expect(screen.getByText('Server name')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Host keys' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Auth' })).toBeTruthy();
    expect(screen.getByLabelText('Set include')).toBeTruthy();
    expect(screen.getByLabelText('Extra').tagName).toBe('TEXTAREA');
  });

  it('REQ-WEB-009 submits typed values and leaves empty optional fields out', async () => {
    const onSubmit = renderForm();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/^Host \*/), 'sftp.example.com');
    await user.click(screen.getByRole('button', { name: 'Add host keys' }));
    await user.type(screen.getByLabelText(/^Host keys 1/), 'SHA256:abc');
    await user.click(screen.getByLabelText('Set include'));
    await user.selectOptions(screen.getByLabelText('Kind *'), 'glob');
    await user.type(screen.getByLabelText(/^Pattern/), '*.edi');
    await user.selectOptions(screen.getByLabelText('Passive'), 'false');
    await user.click(screen.getByRole('button', { name: 'Add headers' }));
    await user.type(screen.getByLabelText('Headers 1 name'), 'X-Test');
    await user.type(screen.getByLabelText('Headers 1 value'), 'yes');
    await user.click(screen.getByRole('button', { name: 'Add routes' }));
    await user.type(screen.getByLabelText(/^Path/), '/in');
    await user.type(screen.getByLabelText('Extra'), '7');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0]).toEqual({
      host: 'sftp.example.com',
      port: 22,
      passive: false,
      rename: true,
      hostKeys: ['SHA256:abc'],
      include: { kind: 'glob', pattern: '*.edi' },
      auth: { kind: 'none' },
      headers: { 'X-Test': 'yes' },
      routes: [{ path: '/in' }],
      extra: 7,
    });
  });

  it('REQ-WEB-009 Q-345 an optional record without rows is left out, a required one is kept', () => {
    expect(fromFormValue(settings, toFormValue(settings, { host: 'h' }))).not.toHaveProperty(
      'headers',
    );
    expect(
      fromFormValue(settings, { host: 'h', headers: [{ key: '', value: 'x' }] }),
    ).not.toHaveProperty('headers');
    const required: JsonSchema = { ...settings, required: ['headers'] };
    expect(fromFormValue(required, { headers: [] })).toMatchObject({ headers: {} });
  });

  // Shaped like the X12 envelope settings: `overridableFields` is an optional list (WP-318).
  const envelope: JsonSchema = {
    type: 'object',
    properties: {
      senderId: { type: 'string' },
      overridableFields: { type: 'array', items: { type: 'string' } },
    },
  };

  it('REQ-WEB-009 Q-440 an optional list without rows is left out, a required one is kept', () => {
    // AC1: no rows, and only blank rows, both leave the key out.
    expect(fromFormValue(envelope, { senderId: 'A', overridableFields: [] })).toEqual({
      senderId: 'A',
    });
    expect(
      fromFormValue(envelope, { overridableFields: [{ value: '' }, { value: '' }] }),
    ).not.toHaveProperty('overridableFields');
    // AC3: a required list with no rows still gives `[]`.
    const required: JsonSchema = { ...envelope, required: ['overridableFields'] };
    expect(fromFormValue(required, { overridableFields: [] })).toEqual({ overridableFields: [] });
    expect(fromFormValue(required, { overridableFields: [{ value: '' }] })).toEqual({
      overridableFields: [],
    });
  });

  it('REQ-WEB-009 Q-440 an optional list with a non-blank row is kept in row order', () => {
    // AC2
    const form = { overridableFields: [{ value: 'ISA06' }, { value: '' }, { value: 'GS02' }] };
    expect(fromFormValue(envelope, form)).toEqual({ overridableFields: ['ISA06', 'GS02'] });
  });

  it('REQ-WEB-009 Q-440 an optional list of objects without rows is left out, with a row kept', () => {
    // AC4: `routes` is an optional list of objects in the WP-509 settings schema.
    const base = { host: 'h', hostKeys: [{ value: 'SHA256:a' }] };
    expect(fromFormValue(settings, { ...base, routes: [] })).not.toHaveProperty('routes');
    expect(fromFormValue(settings, { ...base, routes: [{ path: '/in' }] })).toMatchObject({
      routes: [{ path: '/in' }],
    });
  });

  it('REQ-WEB-009 Q-500 a stored empty optional list is not kept when saved unchanged', () => {
    // AC5: the form cannot tell an absent list from an empty one (Q-440 did not choose option 3),
    // so a stored `[]` round-trips to no key. Set an explicit `[]` through the API (SPEC-Q-500).
    const stored = { senderId: 'A', overridableFields: [] };
    expect(toFormValue(envelope, stored)).toEqual(toFormValue(envelope, { senderId: 'A' }));
    expect(fromFormValue(envelope, toFormValue(envelope, stored))).toEqual({ senderId: 'A' });
  });

  it('REQ-WEB-009 Q-440 the form submits no key for an untouched optional list', async () => {
    // AC7
    const onSubmit = renderForm({ value: { host: 'h', hostKeys: ['SHA256:x'] } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty('routes');
    await user.click(screen.getByRole('button', { name: 'Add routes' }));
    await user.type(screen.getByLabelText(/^Path/), '/in');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1]?.[0]).toMatchObject({ routes: [{ path: '/in' }] });
  });

  it('REQ-WEB-009 Q-506 an optional list with a schema default still gives []', () => {
    const withDefault: JsonSchema = {
      type: 'object',
      properties: { identifiers: { type: 'array', default: [], items: { type: 'string' } } },
    };
    expect(fromFormValue(withDefault, { identifiers: [] })).toEqual({ identifiers: [] });
    expect(fromFormValue(withDefault, { identifiers: [{ value: '' }] })).toEqual({
      identifiers: [],
    });
  });

  it('REQ-WEB-009 Q-440 an empty optional list nested in an object or variant is left out', () => {
    const nested: JsonSchema = {
      type: 'object',
      properties: {
        envelope,
        auth: {
          oneOf: [
            {
              type: 'object',
              properties: {
                kind: { const: 'oauth' },
                scopes: { type: 'array', items: { type: 'string' } },
              },
              required: ['kind'],
            },
          ],
        },
      },
    };
    const form = { envelope: { senderId: 'A', overridableFields: [] }, auth: { scopes: [] } };
    expect(fromFormValue(nested, form)).toEqual({
      envelope: { senderId: 'A' },
      auth: { kind: 'oauth' },
    });
  });

  it('REQ-WEB-009 Q-505 an optional min(1) list with no rows does not block the save', async () => {
    // Shaped like http-out `successCodes` and smtp `cc`: optional with minItems 1.
    const codes: JsonSchema = {
      type: 'object',
      properties: {
        url: { type: 'string' },
        successCodes: { type: 'array', minItems: 1, items: { type: 'integer' } },
      },
      required: ['url'],
    };
    const onSubmit = renderForm({ schema: codes, value: { url: 'https://x.example' } });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ url: 'https://x.example' }));
    // A required list keeps its minItems check ('REQ-WEB-007 client validation errors ...').
  });

  it('REQ-WEB-009 switches union variants by their tag', async () => {
    const onSubmit = renderForm({ value: { host: 'h', hostKeys: ['SHA256:x'] } });
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Kind'), 'oauth');
    await user.type(screen.getByLabelText(/^Url/), 'https://auth.example.com/token');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0]?.[0].auth).toEqual({
      kind: 'oauth',
      url: 'https://auth.example.com/token',
    });
  });

  it('REQ-WEB-009 submits a fixed const property, such as the envelope settings tag', async () => {
    const tagged: JsonSchema = {
      type: 'object',
      properties: { editype: { type: 'string', const: 'x12' }, senderId: { type: 'string' } },
      required: ['editype'],
    };
    const onSubmit = renderForm({ schema: tagged });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ editype: 'x12' }));
    expect(fromFormValue(tagged, { senderId: 'ACME' })).toEqual({
      editype: 'x12',
      senderId: 'ACME',
    });
  });

  it('REQ-WEB-007 client validation errors are inline, linked and announced', async () => {
    const onSubmit = renderForm();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/^Port/), '{selectall}70000');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    const host = screen.getByLabelText(/^Host \*/);
    await waitFor(() => expect(host.getAttribute('aria-invalid')).toBe('true'));
    const alerts = screen.getAllByRole('alert').map((a) => a.textContent);
    expect(alerts).toContain('Host is required');
    expect(alerts).toContain('At most 65535');
    expect(alerts).toContain('Host keys: add at least 1');
    expect(host.getAttribute('aria-describedby')).toContain('-error');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('REQ-API-004 a UserError field path shows inline on that field; others above the form', async () => {
    const onSubmit = vi.fn().mockResolvedValue([
      { field: ['host'], code: 'CONFIG_INVALID', message: 'Host is unreachable' },
      { field: ['nope'], code: 'CONFLICT', message: 'Code already used' },
    ]);
    render(
      <SchemaForm
        schema={settings}
        label="Settings"
        value={{ host: 'h', hostKeys: ['SHA256:x'] }}
        onSubmit={onSubmit}
      />,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Host is unreachable');
    const host = screen.getByLabelText(/^Host \*/);
    expect(host.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(`${host.id}-error`)?.textContent).toBe('Host is unreachable');
    expect(screen.getByText('Code already used').closest('[role="alert"]')).toBeTruthy();
  });

  it('REQ-WEB-004 readOnly disables every field and shows no submit button', () => {
    renderForm({ readOnly: true, value: { host: 'h' } });
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect((screen.getByLabelText(/^Host/) as HTMLInputElement).value).toBe('h');
    expect(screen.getByLabelText(/^Host/).closest('fieldset')?.disabled).toBe(true);
  });
});

/** Server HTML as the browser shows it before hydration: no React has run on it. */
function serverRendered(node: React.ReactElement): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = renderToString(node);
  return root;
}

const byName = (root: HTMLElement, name: string) =>
  root.querySelector(`[name="${name}"]`) as HTMLInputElement | null;
/** The option the server marked `selected` (happy-dom's `select.value` ignores it). */
const chosen = (root: HTMLElement, name: string) =>
  (root.querySelector(`select[name="${name}"] option[selected]`) as HTMLOptionElement | null)
    ?.value;

describe('REQ-WEB-009 server-rendered stored values', () => {
  const stored = {
    host: 'sftp.example.test',
    port: 2222,
    passive: false,
    rename: false,
    mode: 'ascii',
    hostKeys: ['SHA256:abc'],
    auth: { kind: 'oauth', url: 'https://idp.example.test' },
    headers: { 'X-Trace': 'on' },
    routes: [{ path: '/in' }],
    extra: 5,
  };

  it('REQ-WEB-009 the server HTML carries every stored value before hydration', () => {
    const root = serverRendered(<SchemaForm schema={settings} label="Settings" value={stored} />);
    expect(byName(root, 'host')?.value).toBe('sftp.example.test');
    expect(byName(root, 'port')?.value).toBe('2222');
    expect(chosen(root, 'passive')).toBe('false');
    expect((byName(root, 'rename') as HTMLInputElement).checked).toBe(false);
    expect(chosen(root, 'mode')).toBe('ascii');
    expect(byName(root, 'hostKeys.0.value')?.value).toBe('SHA256:abc');
    expect(chosen(root, 'auth.kind')).toBe('oauth');
    expect(byName(root, 'auth.url')?.value).toBe('https://idp.example.test');
    expect(byName(root, 'headers.0.key')?.value).toBe('X-Trace');
    expect(byName(root, 'headers.0.value')?.value).toBe('on');
    expect(byName(root, 'routes.0.path')?.value).toBe('/in');
    expect(byName(root, 'extra')?.value).toBe('5');
  });

  it('REQ-WEB-009 a boolean with a true default is checked in the server HTML', () => {
    const root = serverRendered(<SchemaForm schema={settings} label="Settings" value={{}} />);
    expect((byName(root, 'rename') as HTMLInputElement).checked).toBe(true);
    expect(byName(root, 'host')?.value).toBe('');
  });

  it('REQ-CH-004 the server HTML never carries a stored secret', () => {
    const secrets = secretFieldsSchema([{ name: 'password', required: true }]);
    const html = renderToString(
      <SchemaForm schema={secrets} label="Secret" value={{ password: 'stored-value' }} />,
    );
    expect(html).not.toContain('stored-value');
  });

  it('REQ-WEB-009 a row added after removing a stored row starts blank', async () => {
    renderForm({ value: { host: 'h', hostKeys: ['SHA256:abc'] } });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Remove host keys 1' }));
    await user.click(screen.getByRole('button', { name: 'Add host keys' }));
    expect((screen.getByLabelText(/^Host keys 1/) as HTMLInputElement).value).toBe('');
  });
});

describe('REQ-CH-004 write-only secret fields', () => {
  const secrets = secretFieldsSchema([
    { name: 'password', required: true, description: 'Account password' },
    { name: 'token', required: false },
  ]);

  it('REQ-CH-004 a secret input never shows a stored value', () => {
    render(<SchemaForm schema={secrets} label="Secret" value={{ password: 'stored-value' }} />);
    const input = screen.getByLabelText(/^Password/) as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.value).toBe('');
    expect(input.autocomplete).toBe('new-password');
    expect(screen.getAllByText(/Write-only/)).toHaveLength(2);
    expect(document.body.innerHTML).not.toContain('stored-value');
  });

  it('REQ-CH-004 submits only the entered secret fields', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(<SchemaForm schema={secrets} label="Secret" onSubmit={onSubmit} submitLabel="Set" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/^Password/), 'pw');
    await user.click(screen.getByRole('button', { name: 'Set' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ password: 'pw' }));
  });
});

describe('REQ-WEB-009 JSON Schema helpers', () => {
  it('REQ-WEB-009 classifies nodes', () => {
    expect(kindOf({ anyOf: [{ type: 'string' }, { type: 'null' }] })).toBe('string');
    expect(kindOf({ type: 'object' })).toBe('json');
    expect(
      kindOf({ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } }),
    ).toBe('json');
    expect(kindOf({})).toBe('json');
    expect(humanize('connectTimeoutMs')).toBe('Connect timeout ms');
    expect(humanize('key_prefix')).toBe('Key prefix');
  });

  it('REQ-WEB-009 round-trips stored values', () => {
    const stored = {
      host: 'h',
      port: 2222,
      passive: true,
      mode: 'ascii',
      hostKeys: ['SHA256:a'],
      auth: { kind: 'oauth', url: 'https://x.example' },
      headers: { A: '1' },
      routes: [{ path: '/p' }],
      extra: { any: 1 },
    };
    expect(fromFormValue(settings, toFormValue(settings, stored))).toEqual({
      ...stored,
      rename: true,
    });
    expect(fromFormValue({ enum: [1, 2] }, '2')).toBe(2);
    expect(fromFormValue(settings, null)).toBeUndefined();
  });

  it('REQ-API-004 maps error paths to field names', () => {
    const form = toFormValue(settings, { auth: { kind: 'oauth' } });
    expect(fieldNameFor(settings, ['host'])).toBe('host');
    expect(fieldNameFor(settings, ['hostKeys', '0'])).toBe('hostKeys.0.value');
    expect(fieldNameFor(settings, ['routes', '1', 'path'])).toBe('routes.1.path');
    expect(fieldNameFor(settings, ['auth', 'url'], form)).toBe('auth.url');
    expect(fieldNameFor(settings, ['headers', 'X'])).toBe('headers');
    expect(fieldNameFor(settings, ['extra', 'deep'])).toBe('extra');
    expect(fieldNameFor(settings, ['unknown'])).toBeNull();
    expect(fieldNameFor(settings, ['host', 'deeper'])).toBeNull();
    expect(fieldNameFor(settings, ['auth', 'missing'])).toBeNull();
  });
});
