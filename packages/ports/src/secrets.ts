/** Channel credentials and keys. Values never reach any other store or a log (REQ-DB-006). */
export interface SecretStore {
  /** Unknown ref: SpurError NOT_FOUND. */
  get(ref: string): Promise<Record<string, string>>;
  put(ref: string, value: Record<string, string>): Promise<string>; // returns ref
}
