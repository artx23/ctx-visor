import { ProgressBar } from '../../components/ui';
import { formatInteger } from '../../lib/format';
import type { LocalSessionReaderStatus } from '../../types/studio';

export function isReadingHistory(reader: LocalSessionReaderStatus): boolean {
  return reader.scanProgress !== null || reader.lastScannedAt === null;
}

export function HistoryProgress({
  reader: { scanProgress },
  note,
}: {
  reader: LocalSessionReaderStatus;
  note: string;
}) {
  const sessionsTotal = scanProgress?.filesTotal ?? null;
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-visor-border bg-visor-surface px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <p className="text-sm font-medium text-visor-fg">Reading your session history</p>
        {scanProgress && sessionsTotal !== null && (
          <p className="text-ui tabular-nums text-visor-muted">
            Session {formatInteger(scanProgress.filesStarted)} of {formatInteger(sessionsTotal)}
          </p>
        )}
      </div>
      {scanProgress && sessionsTotal !== null && (
        <ProgressBar
          value={scanProgress.filesStarted}
          max={sessionsTotal}
          label="Reading session history"
        />
      )}
      <p className="text-ui text-visor-muted">{note}</p>
    </div>
  );
}
