import { builder } from '../builder.ts';
import type { ArtifactErrorRec } from '../records.ts';
import { SeverityEnum } from './common.ts';

// Problem shapes shared by several areas.

export interface ValidationIssueShape {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  recordId: string | null;
  path: string | null;
  fieldAddr: string | null;
  line: number | null;
  byteOffset: number | null;
}

/** A parse or validation finding with its location (REQ-GRM-004). */
export const ValidationIssue = builder
  .objectRef<ValidationIssueShape>('ValidationIssue')
  .implement({
    fields: (t) => ({
      code: t.exposeString('code'),
      severity: t.expose('severity', { type: SeverityEnum }),
      message: t.exposeString('message'),
      recordId: t.exposeString('recordId', { nullable: true }),
      path: t.exposeString('path', { nullable: true }),
      fieldAddr: t.exposeString('fieldAddr', { nullable: true }),
      line: t.exposeInt('line', { nullable: true }),
      byteOffset: t.exposeInt('byteOffset', { nullable: true }),
    }),
  });

/** An error recorded on an artifact, with catalogue severity, retryability and help. */
export const ArtifactError = builder.objectRef<ArtifactErrorRec>('ArtifactError').implement({
  fields: (t) => ({
    code: t.exposeString('code'),
    message: t.exposeString('message'),
    severity: t.expose('severity', { type: SeverityEnum }),
    retryable: t.exposeBoolean('retryable'),
    help: t.exposeString('help', { nullable: true }),
    tenantCode: t.exposeString('tenantCode', { nullable: true }),
    details: t.expose('details', { type: 'JSON', nullable: true }),
  }),
});

export interface ScriptErrorShape {
  code: string;
  message: string;
  file: string | null;
  line: number | null;
  column: number | null;
}

/** A mapping script error with its source location (REQ-SCR-008). */
export const ScriptError = builder.objectRef<ScriptErrorShape>('ScriptError').implement({
  fields: (t) => ({
    code: t.exposeString('code'),
    message: t.exposeString('message'),
    file: t.exposeString('file', { nullable: true }),
    line: t.exposeInt('line', { nullable: true }),
    column: t.exposeInt('column', { nullable: true }),
  }),
});
