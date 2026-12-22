// The benchmark's clock adapter: the only wall clock read, for the run's start time (REQ-CON-006).
// biome-ignore lint/plugin: the benchmark tool's clock adapter (REQ-CON-006)
export const systemClock = (): Date => new Date();
