// @vitest-environment happy-dom
import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import { type JsonSchema, SchemaForm } from '@spur/ui';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { createFormRegistry } from '../scripts/form-registry';
import { channelFormSchema } from '../src/lib/config-forms';
import { buildFormSchemas } from '../src/lib/form-schemas';

// WP-902 AC4: the channel and envelope forms show the descriptions the settings schemas carry
// (REQ-WEB-009), so the forms and the generated settings reference read one source.

afterEach(cleanup);

const schemas = buildFormSchemas(createFormRegistry(), {
  envelopeProfileSettings: envelopeProfileSettingsSchema,
  partnerAttributes: partnerAttributesSchema,
});

/** Descriptions of a schema's top-level fields; fixed `const` tags render no field. */
const fieldDescriptions = (schema: JsonSchema): string[] =>
  Object.values(schema.properties ?? {})
    .filter((field) => !('const' in field))
    .map((field) => field.description ?? '');

/**
 * An optional object shows its fields, and its description, once its "Set …" box is ticked;
 * every top-level one is ticked here.
 */
function openOptionalGroups(form: HTMLElement): void {
  for (const box of within(form).queryAllByRole('checkbox', { name: /^Set / })) {
    fireEvent.click(box);
  }
}

function expectShown(form: HTMLElement, descriptions: string[]): void {
  openOptionalGroups(form);
  expect(descriptions.length).toBeGreaterThan(0);
  for (const description of descriptions) {
    expect(description).not.toBe('');
    expect(within(form).getAllByText(description).length, description).toBeGreaterThan(0);
  }
}

describe('WP-902 AC4 REQ-WEB-009 the generated forms show the schema descriptions', () => {
  it('WP-902 AC4 REQ-WEB-009 the sftp inbound channel form shows each field description', () => {
    const sftp = schemas.channels.find((c) => c.type === 'sftp' && c.direction === 'IN');
    if (sftp === undefined) throw new Error('No sftp inbound form');
    render(<SchemaForm schema={channelFormSchema(sftp.settings, 'IN')} label="sftp" />);
    const form = screen.getByRole('form', { name: 'sftp' });
    expectShown(form, fieldDescriptions(sftp.settings));
    expect(within(form).getByText(/duplicate window/)).toBeTruthy();
  });

  it('WP-902 AC4 REQ-WEB-009 the X12 envelope form shows each field description', () => {
    const x12 = schemas.envelope.X12;
    if (x12 === undefined) throw new Error('No X12 envelope form');
    render(<SchemaForm schema={x12} label="X12" />);
    const form = screen.getByRole('form', { name: 'X12' });
    expectShown(form, fieldDescriptions(x12));
    expect(within(form).getByText(/^ISA06:/)).toBeTruthy();
  });
});
