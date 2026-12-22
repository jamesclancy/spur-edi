/** Where a load run sends files: one of the channel twins. */
export interface LoadTarget {
  send(name: string, bytes: Buffer): Promise<void>;
  close(): Promise<void>;
}
