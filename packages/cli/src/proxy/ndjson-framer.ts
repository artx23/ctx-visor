import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;

export interface NdjsonFramerOptions {
  maxFrameBytes?: number;
  onFrame: (line: string) => void;
  onOversizedFrame?: (droppedBytes: number) => void;
}

export function attachNdjsonFramer(
  stream: Readable,
  options: NdjsonFramerOptions,
): { detach: () => void } {
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
  const decoder = new StringDecoder('utf8');
  let chunks: string[] = [];
  let bufferedBytes = 0;
  let discardingOversized = false;
  let discardedBytes = 0;

  const resetBuffer = () => {
    chunks = [];
    bufferedBytes = 0;
  };

  const emitLine = (rawLine: string) => {
    const cleaned = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (cleaned.trim().length === 0) {
      return;
    }
    options.onFrame(cleaned);
  };

  const drainCompleteLines = (textChunk: string) => {
    if (!textChunk) {
      return;
    }

    let cursor = 0;

    while (cursor < textChunk.length) {
      const nlIdx = textChunk.indexOf('\n', cursor);

      if (discardingOversized) {
        if (nlIdx < 0) {
          discardedBytes += Buffer.byteLength(textChunk.slice(cursor), 'utf8');
          return;
        }
        discardedBytes += Buffer.byteLength(textChunk.slice(cursor, nlIdx), 'utf8');
        options.onOversizedFrame?.(discardedBytes);
        discardingOversized = false;
        discardedBytes = 0;
        cursor = nlIdx + 1;
        continue;
      }

      if (nlIdx < 0) {
        const tailPiece = textChunk.slice(cursor);
        const tailBytes = Buffer.byteLength(tailPiece, 'utf8');
        if (bufferedBytes + tailBytes > maxFrameBytes) {
          discardingOversized = true;
          discardedBytes = bufferedBytes + tailBytes;
          resetBuffer();
        } else {
          chunks.push(tailPiece);
          bufferedBytes += tailBytes;
        }
        return;
      }

      const headPiece = textChunk.slice(cursor, nlIdx);
      const headBytes = Buffer.byteLength(headPiece, 'utf8');
      const totalFrameBytes = bufferedBytes + headBytes;
      cursor = nlIdx + 1;

      if (totalFrameBytes > maxFrameBytes) {
        resetBuffer();
        options.onOversizedFrame?.(totalFrameBytes);
        continue;
      }

      const candidate = chunks.length === 0 ? headPiece : `${chunks.join('')}${headPiece}`;
      resetBuffer();
      emitLine(candidate);
    }
  };

  const onData = (chunk: Buffer | string) => {
    const decoded = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    drainCompleteLines(decoded);
  };

  const onEnd = () => {
    const tail = decoder.end();
    if (tail) {
      drainCompleteLines(tail);
    }
    if (discardingOversized) {
      options.onOversizedFrame?.(discardedBytes);
      discardingOversized = false;
      discardedBytes = 0;
      return;
    }
    if (chunks.length > 0) {
      const finalFrame = chunks.join('');
      const finalBytes = bufferedBytes;
      resetBuffer();
      if (finalBytes > maxFrameBytes) {
        options.onOversizedFrame?.(finalBytes);
      } else {
        emitLine(finalFrame);
      }
    }
  };

  stream.on('data', onData);
  stream.on('end', onEnd);

  return {
    detach: () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      resetBuffer();
    },
  };
}
