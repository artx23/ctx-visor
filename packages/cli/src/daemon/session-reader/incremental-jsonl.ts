import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';

export interface FileReadCursor {
  ino: number;
  offset: number;
  size: number;
  mtimeMs: number;
  headDigest?: string;
  skipUntilNewline?: boolean;
}

export interface IncrementalJsonlReadOptions {
  chunkBytes?: number;
  maxSingleLineBytes?: number;
  /** Stop after about this much, but never before finishing at least one line. */
  maxPassBytes?: number;
}

export interface IncrementalJsonlReadResult {
  reset: boolean;
  cursor: FileReadCursor;
  lines: string[];
  /** The pass limit was reached before the end of the file. */
  hasMore: boolean;
}

export interface JsonlIngestOptions<A extends { cursor?: FileReadCursor }> {
  filePath: string;
  byFile: Map<string, A>;
  createFresh: () => A;
  applyLine: (acc: A, line: string) => void;
}

const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_SINGLE_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_PASS_BYTES = 8 * 1024 * 1024;
const HEAD_FINGERPRINT_BYTES = 256;
/** Reading and parsing this much takes a few milliseconds, so it bounds how long one step blocks. */
export const INGEST_PASS_BYTES = 256 * 1024;
const INGEST_MAX_LINE_BYTES = 16 * 1024 * 1024;

function computeHeadDigest(fd: number, fileSize: number): string {
  const sampleLen = Math.min(HEAD_FINGERPRINT_BYTES, fileSize);
  if (sampleLen <= 0) {
    return '';
  }
  const sample = Buffer.allocUnsafe(sampleLen);
  const read = readSync(fd, sample, 0, sampleLen, 0);
  if (read <= 0) {
    return '';
  }
  return createHash('sha256').update(sample.subarray(0, read)).digest('hex').slice(0, 16);
}

export function isSafeRegularFile(filePath: string): boolean {
  try {
    const lst = lstatSync(filePath);
    return !lst.isSymbolicLink() && lst.isFile();
  } catch {
    return false;
  }
}

/** False for a link to a directory: transcripts are read only from the folders of the agent. */
export function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** For ordering files by recency; a missing or unreadable path counts as oldest. */
export function mtimeMsOrZero(path: string): number {
  try {
    return lstatSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export function readIncrementalJsonlLines(
  filePath: string,
  prevCursor?: FileReadCursor,
  options: IncrementalJsonlReadOptions = {},
): IncrementalJsonlReadResult {
  const chunkBytes = Math.max(4_096, options.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  const maxSingleLineBytes = Math.max(
    16_384,
    options.maxSingleLineBytes ?? DEFAULT_MAX_SINGLE_LINE_BYTES,
  );
  const maxPassBytes = Math.max(chunkBytes, options.maxPassBytes ?? DEFAULT_MAX_PASS_BYTES);

  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error('Refusing to read non-regular or symbolic-link JSONL file.');
  }

  const fd = openSync(filePath, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error('Descriptor does not point to a regular file.');
    }

    const ino = Number(st.ino);
    const size = Number(st.size);
    const mtimeMs = Number(st.mtimeMs);
    const headDigest = computeHeadDigest(fd, size);

    let reset = false;
    let startOffset = 0;
    let oversizedLine = false;

    if (prevCursor) {
      // Compare only the bytes that existed last time, so short files that grew are covered too.
      const headRewritten =
        prevCursor.headDigest !== undefined &&
        prevCursor.headDigest !== computeHeadDigest(fd, Math.min(prevCursor.size, size));

      // Appends always grow the file, so a new mtime at the same size means an in-place rewrite.
      const rewrittenInPlace = size === prevCursor.size && mtimeMs !== prevCursor.mtimeMs;

      if (
        prevCursor.ino !== ino ||
        size < prevCursor.size ||
        headRewritten ||
        rewrittenInPlace
      ) {
        reset = true;
        startOffset = 0;
      } else if (size === prevCursor.offset) {
        return {
          reset: false,
          cursor: {
            ino,
            offset: prevCursor.offset,
            size,
            mtimeMs,
            headDigest,
            skipUntilNewline: prevCursor.skipUntilNewline,
          },
          lines: [],
          hasMore: false,
        };
      } else {
        startOffset = prevCursor.offset;
        oversizedLine = prevCursor.skipUntilNewline === true;
      }
    }

    const lines: string[] = [];
    const readBuf = Buffer.allocUnsafe(chunkBytes);
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;

    let filePos = startOffset;
    let lastSafeResumeOffset = startOffset;
    let hasMore = false;

    while (filePos < size) {
      // Stopping inside the first line would make every later pass read it again, forever.
      if (filePos - startOffset >= maxPassBytes && lastSafeResumeOffset > startOffset) {
        hasMore = true;
        break;
      }
      const toRead = Math.min(chunkBytes, size - filePos);
      const bytesRead = readSync(fd, readBuf, 0, toRead, filePos);
      if (bytesRead <= 0) {
        break;
      }

      let sliceStart = 0;
      // `indexOf` is native; checking each byte here took a quarter of the first scan.
      for (
        let i = readBuf.indexOf(0x0a);
        i !== -1 && i < bytesRead;
        i = readBuf.indexOf(0x0a, i + 1)
      ) {
        const segmentLen = i - sliceStart;
        if (!oversizedLine) {
          if (pendingBytes + segmentLen <= maxSingleLineBytes) {
            let lineText: string;
            if (pendingChunks.length === 0) {
              lineText = readBuf.toString('utf8', sliceStart, i);
            } else {
              if (segmentLen > 0) {
                pendingChunks.push(Buffer.from(readBuf.subarray(sliceStart, i)));
              }
              lineText = Buffer.concat(pendingChunks, pendingBytes + segmentLen).toString('utf8');
            }
            if (lineText.endsWith('\r')) {
              lineText = lineText.slice(0, -1);
            }
            if (lineText.trim().length > 0) {
              lines.push(lineText);
            }
          }
        }

        pendingChunks = [];
        pendingBytes = 0;
        oversizedLine = false;
        sliceStart = i + 1;
        lastSafeResumeOffset = filePos + i + 1;
      }

      if (sliceStart < bytesRead) {
        const remLen = bytesRead - sliceStart;
        if (!oversizedLine) {
          if (pendingBytes + remLen <= maxSingleLineBytes) {
            pendingChunks.push(Buffer.from(readBuf.subarray(sliceStart, bytesRead)));
            pendingBytes += remLen;
          } else {
            pendingChunks = [];
            pendingBytes = 0;
            oversizedLine = true;
          }
        }
      }

      filePos += bytesRead;
      if (oversizedLine) {
        // Advance resume offset while discarding an oversized line so pass limits never wedge at startOffset.
        lastSafeResumeOffset = filePos;
      }
    }

    return {
      reset,
      cursor: {
        ino,
        offset: lastSafeResumeOffset,
        size,
        mtimeMs,
        headDigest,
        skipUntilNewline: oversizedLine,
      },
      lines,
      hasMore,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Feeds the unread lines of a file to its accumulator and returns it, or null when the file cannot
 * be read. Yields between passes so that a large file does not hold up the event loop. The cursor
 * and the lines it covers always move together, so a scan can be dropped at any yield and resumed
 * later without losing or repeating a line.
 */
export function* ingestJsonlFile<A extends { cursor?: FileReadCursor }>(
  options: JsonlIngestOptions<A>,
): Generator<void, A | null> {
  const { filePath, byFile } = options;
  let acc = byFile.get(filePath);
  for (;;) {
    let pass: IncrementalJsonlReadResult;
    try {
      pass = readIncrementalJsonlLines(filePath, acc?.cursor, {
        maxPassBytes: INGEST_PASS_BYTES,
        maxSingleLineBytes: INGEST_MAX_LINE_BYTES,
      });
    } catch {
      byFile.delete(filePath);
      return null;
    }

    if (!acc || pass.reset) {
      acc = options.createFresh();
      byFile.set(filePath, acc);
    }
    acc.cursor = pass.cursor;
    for (const line of pass.lines) {
      try {
        options.applyLine(acc, line);
      } catch {
        // One odd line must not cost the rest of the file.
      }
    }
    if (!pass.hasMore) {
      return acc;
    }
    yield;
  }
}
