/** Channel credentials and keys. Values never reach any other store or a log (REQ-DB-006). */
export interface SecretStore {
  /** Unknown ref: SpurError NOT_FOUND. */
  get(ref: string): Promise<Record<string, string>>;
  put(ref: string, value: Record<string, string>): Promise<string>; // returns ref
  /**
   * Removes the secret. Deleting an unknown ref is a no-op, so retries are safe. Afterwards `get`
   * answers NOT_FOUND. Under `aws` the secret is scheduled for deletion with the shortest recovery
   * window Secrets Manager allows and is unreadable at once.
   */
  delete(ref: string): Promise<void>;
}
