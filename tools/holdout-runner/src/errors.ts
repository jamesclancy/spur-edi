/** A usage error or an invalid scenario: the CLI exits with code 2. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}
