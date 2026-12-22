/** Roles in ascending order of power (section 15). Values match the GraphQL `Role` enum. */
export const ROLES = ['VIEWER', 'OPERATOR', 'DEVELOPER', 'ADMIN'] as const;
export type Role = (typeof ROLES)[number];

/** The section 15 role matrix: each capability and the lowest role that has it. */
export const CAPABILITIES = {
  view: 'VIEWER',
  downloadPayload: 'OPERATOR',
  viewTree: 'OPERATOR',
  retry: 'OPERATOR',
  reprocess: 'OPERATOR',
  resend: 'OPERATOR',
  discard: 'OPERATOR',
  runRoute: 'OPERATOR',
  editConfig: 'DEVELOPER',
  editGrammar: 'DEVELOPER',
  editMapping: 'DEVELOPER',
  editCodeList: 'DEVELOPER',
  publish: 'DEVELOPER',
  /** Publish a mapping while test cases fail, with a recorded reason (REQ-SCR-011). */
  overridePublish: 'ADMIN',
  setChannelSecret: 'ADMIN',
  resetCounter: 'ADMIN',
  manageUsers: 'ADMIN',
  manageApiKeys: 'ADMIN',
  applyBundle: 'ADMIN',
} as const satisfies Record<string, Role>;
export type Capability = keyof typeof CAPABILITIES;

/** True when `role` is `min` or above. */
export function roleAtLeast(role: Role, min: Role): boolean {
  return ROLES.indexOf(role) >= ROLES.indexOf(min);
}

/** True when `role` has `capability` in the section 15 matrix. */
export function can(role: Role | null | undefined, capability: Capability): boolean {
  return role != null && roleAtLeast(role, CAPABILITIES[capability]);
}
