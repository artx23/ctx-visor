import type { SecretRedactor } from '../engines/secret-redactor.js';

const MAX_PEM_BUFFER_BYTES = 32 * 1024;
const PEM_BEGIN_LINE_REGEX = /-----BEGIN (?:PGP PRIVATE KEY BLOCK|(?:[A-Z0-9]+ )*PRIVATE KEY)-----/;
const PEM_END_LINE_REGEX = /-----END (?:PGP PRIVATE KEY BLOCK|(?:[A-Z0-9]+ )*PRIVATE KEY)-----/;

export class DiagnosticLineRedactor {
  private pemBuffer: string[] = [];
  private pemBytes = 0;
  private discardingUntilEnd = false;

  public processLine(line: string, redactor: SecretRedactor): string | undefined {
    if (this.discardingUntilEnd) {
      if (PEM_END_LINE_REGEX.test(line)) {
        this.discardingUntilEnd = false;
      }
      return undefined;
    }

    if (this.pemBuffer.length > 0) {
      this.pemBuffer.push(line);
      this.pemBytes += Buffer.byteLength(line, 'utf8') + 1;

      if (PEM_END_LINE_REGEX.test(line)) {
        const joined = this.pemBuffer.join('\n');
        this.resetBuffer();
        return redactor.redactString(joined).value;
      }

      if (this.pemBytes > MAX_PEM_BUFFER_BYTES) {
        this.resetBuffer();
        this.discardingUntilEnd = true;
        return '[REDACTED:PRIVATE_KEY]';
      }

      return undefined;
    }

    if (PEM_BEGIN_LINE_REGEX.test(line) && !PEM_END_LINE_REGEX.test(line)) {
      this.pemBuffer.push(line);
      this.pemBytes = Buffer.byteLength(line, 'utf8');
      return undefined;
    }

    return redactor.redactString(line).value;
  }

  public flush(): string | undefined {
    const hadBufferedPem = this.pemBuffer.length > 0;
    this.resetBuffer();
    this.discardingUntilEnd = false;
    return hadBufferedPem ? '[REDACTED:PRIVATE_KEY]' : undefined;
  }

  private resetBuffer(): void {
    this.pemBuffer = [];
    this.pemBytes = 0;
  }
}
