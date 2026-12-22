/** Kept by each reader while a scan runs. */
export interface SessionScanProgress {
  filesStarted: number;
  /** Null until the reader has listed its files. */
  filesTotal: number | null;
}
