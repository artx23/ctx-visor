const BYTES_PER_TOKEN_ESTIMATE = 3.8;

export function estimateTokensFast(text: string): number {
  if (!text) {
    return 0;
  }
  const utf8Bytes = Buffer.byteLength(text, 'utf8');
  return Math.ceil(utf8Bytes / BYTES_PER_TOKEN_ESTIMATE);
}

export function estimatePayloadTokensFast(payload: unknown): number {
  if (payload === undefined || payload === null) {
    return 0;
  }
  if (typeof payload === 'string') {
    return estimateTokensFast(payload);
  }
  try {
    return estimateTokensFast(JSON.stringify(payload));
  } catch {
    return 0;
  }
}
