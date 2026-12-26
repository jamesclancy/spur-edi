import { z } from 'zod';

// Shared vocabulary (section 3 glossary, section 13 enums). Values are lower case here;
// the GraphQL layer maps them to upper-case enum values.

/** The editypes of v1.1: the seven of v1, then `idoc`, `tradacoms`, `xlsx` and `template` (CR-043). */
export const EDITYPES = [
  'edifact',
  'x12',
  'xml',
  'json',
  'csv',
  'fixed',
  'raw',
  'idoc',
  'tradacoms',
  'xlsx',
  'template',
] as const;
export const editypeSchema = z.enum(EDITYPES);
export type Editype = z.infer<typeof editypeSchema>;

export const DIRECTIONS = ['in', 'out'] as const;
export const directionSchema = z.enum(DIRECTIONS);
export type Direction = z.infer<typeof directionSchema>;

export const ARTIFACT_KINDS = ['file', 'document'] as const;
export const artifactKindSchema = z.enum(ARTIFACT_KINDS);
export type ArtifactKind = z.infer<typeof artifactKindSchema>;

/** Where an artifact is in the pipeline (section 8). */
export const STAGES = ['received', 'parsed', 'translated', 'enveloped', 'sent'] as const;
export const stageSchema = z.enum(STAGES);
export type Stage = z.infer<typeof stageSchema>;

/** Artifact status; moves only through the table in state-machine.ts (REQ-ENG-001). */
export const STATUSES = ['queued', 'processing', 'ok', 'error', 'discarded', 'superseded'] as const;
export const statusSchema = z.enum(STATUSES);
export type Status = z.infer<typeof statusSchema>;

export const ACK_STATES = [
  'none',
  'expected',
  'accepted',
  'partial',
  'rejected',
  'overdue',
] as const;
export const ackStateSchema = z.enum(ACK_STATES);
export type AckState = z.infer<typeof ackStateSchema>;

export const RUN_TRIGGERS = [
  'schedule',
  'event',
  'manual',
  'retry',
  'reprocess',
  'resend',
] as const;
export const runTriggerSchema = z.enum(RUN_TRIGGERS);
export type RunTrigger = z.infer<typeof runTriggerSchema>;

export const ROLES = ['admin', 'developer', 'operator', 'viewer'] as const;
export const roleSchema = z.enum(ROLES);
export type Role = z.infer<typeof roleSchema>;
