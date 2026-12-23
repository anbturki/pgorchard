/** Where backup files are kept. A new kind of place is a new implementation, chosen in the composition. */
export interface BackupFiles {
  /** Keeps the whole stream under the id. When it rejects, nothing readable may be left under the id. */
  write(id: string, bytes: ReadableStream<Uint8Array>): Promise<void>;
  /** `null` when there is none. */
  read(id: string): Promise<ReadableStream<Uint8Array> | null>;
  /** Fine when there is none. */
  remove(id: string): Promise<void>;
  /** Rejects when a backup could not be written now. */
  check(): Promise<void>;
}
