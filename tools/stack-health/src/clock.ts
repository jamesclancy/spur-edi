/**
 * Wall-clock time for request signing. Probes take it as a parameter (REQ-CON-006);
 * only the CLI entry point reads the system clock.
 */
export type Clock = () => Date;
