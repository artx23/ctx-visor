const MAX_SERVER_NAME_BYTES = 256;
// Strips C0/C1 control characters and ANSI CSI escape sequences for safe terminal output.
const ANSI_ESCAPE_REGEX = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_REGEX = /[\x00-\x08\x0B-\x1F\x7F-\x9F]/g;

export function isValidWrapServerName(raw: string): boolean {
  if (raw.length === 0 || raw !== raw.trim()) {
    return false;
  }
  if (raw.startsWith('-')) {
    return false;
  }
  if (/[\r\n\0]/.test(raw)) {
    return false;
  }
  return Buffer.byteLength(raw, 'utf8') <= MAX_SERVER_NAME_BYTES;
}

export function isValidWrapCommand(raw: string): boolean {
  if (raw.trim().length === 0) {
    return false;
  }
  return !/[\r\n\0]/.test(raw);
}

export function sanitizeTerminalText(text: string): string {
  return text.replace(ANSI_ESCAPE_REGEX, '').replace(CONTROL_CHARS_REGEX, '');
}
