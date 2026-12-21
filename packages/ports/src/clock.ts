/** The only source of time outside adapters (REQ-CON-006). */
export interface Clock {
  now(): Date;
}
