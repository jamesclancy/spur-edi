import schemas from '../generated/form-schemas.json' with { type: 'json' };
import type { FormSchemas } from './form-schemas';

/** The build-time form schemas (scripts/emit-form-schemas.ts, REQ-WEB-009). */
export const FORM_SCHEMAS = schemas as unknown as FormSchemas;
