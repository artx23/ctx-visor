import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const WS_PROTOCOL_V1 = 'ctx-visor.v1';
export const WS_AUTH_PROTOCOL_PREFIX = 'ctx-visor-auth.';

const BOOTSTRAP_CODE_TTL_MS = 60_000;
const UI_SESSION_TTL_MS = 12 * 60 * 60_000;
const MAX_ACTIVE_BOOTSTRAP_CODES = 32;
const MAX_ACTIVE_UI_SESSIONS = 32;

export type AuthScope = 'master' | 'ui';

export function generateDaemonAuthToken(): string {
  return randomBytes(32).toString('hex');
}

export function isTokenEqualConstantTime(
  expectedToken: string,
  candidateToken: string | undefined,
): boolean {
  if (!expectedToken || !candidateToken) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expectedToken, 'utf8').digest();
  const candidateDigest = createHash('sha256').update(candidateToken, 'utf8').digest();
  return timingSafeEqual(expectedDigest, candidateDigest);
}

export function isAllowedLoopbackHost(
  hostHeader: string | undefined,
  boundPort: number,
): boolean {
  if (!hostHeader || !Number.isInteger(boundPort) || boundPort <= 0) {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  return normalized === `127.0.0.1:${boundPort}` || normalized === `localhost:${boundPort}`;
}

export function isAllowedLoopbackOrigin(
  originHeader: string | undefined,
  boundPort: number,
  options: { requireOrigin?: boolean } = {},
): boolean {
  if (originHeader === undefined) {
    return !options.requireOrigin;
  }
  if (!Number.isInteger(boundPort) || boundPort <= 0) {
    return false;
  }
  const normalized = originHeader.trim().toLowerCase();
  return (
    normalized === `http://127.0.0.1:${boundPort}` ||
    normalized === `http://localhost:${boundPort}`
  );
}

export function extractBearerHeaderToken(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') {
    return undefined;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match?.[1];
}

export function extractWsSubprotocolToken(req: IncomingMessage): {
  token?: string;
  hasV1Protocol: boolean;
} {
  const wsProtoHeader = req.headers['sec-websocket-protocol'];
  if (typeof wsProtoHeader !== 'string' || wsProtoHeader.length === 0) {
    return { hasV1Protocol: false };
  }

  const protocols = wsProtoHeader
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  let token: string | undefined;
  let hasV1Protocol = false;

  for (const proto of protocols) {
    if (proto === WS_PROTOCOL_V1) {
      hasV1Protocol = true;
    } else if (proto.startsWith(WS_AUTH_PROTOCOL_PREFIX)) {
      token = proto.slice(WS_AUTH_PROTOCOL_PREFIX.length);
    }
  }

  return { token, hasV1Protocol };
}

export class DaemonAuthManager {
  private readonly masterToken: string;
  private readonly bootstrapCodes = new Map<string, number>();
  private readonly uiSessions = new Map<string, number>();
  private readonly onUiSessionInvalidated?: (token: string) => void;

  public constructor(
    masterToken: string,
    options: { onUiSessionInvalidated?: (token: string) => void } = {},
  ) {
    this.masterToken = masterToken;
    this.onUiSessionInvalidated = options.onUiSessionInvalidated;
  }

  public issueOneTimeUiBootstrapCode(ttlMs = BOOTSTRAP_CODE_TTL_MS): {
    code: string;
    expiresAt: string;
  } {
    this.evictExpired();
    while (this.bootstrapCodes.size >= MAX_ACTIVE_BOOTSTRAP_CODES) {
      const oldest = this.bootstrapCodes.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.bootstrapCodes.delete(oldest);
    }

    const code = generateDaemonAuthToken();
    const expiresAtMs = Date.now() + Math.max(5_000, ttlMs);
    this.bootstrapCodes.set(code, expiresAtMs);
    return {
      code,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  public exchangeBootstrapCodeForUiSession(
    candidateCode: string | undefined,
  ): { uiToken: string; expiresAt: string } | undefined {
    this.evictExpired();
    if (!candidateCode) {
      return undefined;
    }

    let matchedKey: string | undefined;
    for (const activeCode of this.bootstrapCodes.keys()) {
      if (isTokenEqualConstantTime(activeCode, candidateCode)) {
        matchedKey = activeCode;
      }
    }

    if (!matchedKey) {
      return undefined;
    }

    // Strictly single-use bootstrap exchange.
    this.bootstrapCodes.delete(matchedKey);

    while (this.uiSessions.size >= MAX_ACTIVE_UI_SESSIONS) {
      const oldest = this.uiSessions.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.uiSessions.delete(oldest);
      this.onUiSessionInvalidated?.(oldest);
    }

    const uiToken = generateDaemonAuthToken();
    const expiresAtMs = Date.now() + UI_SESSION_TTL_MS;
    this.uiSessions.set(uiToken, expiresAtMs);

    return {
      uiToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  public verifyMasterBearer(req: IncomingMessage): boolean {
    const bearer = extractBearerHeaderToken(req);
    return isTokenEqualConstantTime(this.masterToken, bearer);
  }

  public verifyRestRequest(req: IncomingMessage): { authorized: boolean; scope?: AuthScope } {
    const bearer = extractBearerHeaderToken(req);
    if (!bearer) {
      return { authorized: false };
    }
    // Master token is accepted only from native CLI/IPC callers (no browser Origin header).
    if (req.headers.origin === undefined && isTokenEqualConstantTime(this.masterToken, bearer)) {
      return { authorized: true, scope: 'master' };
    }
    if (this.verifyUiToken(bearer)) {
      return { authorized: true, scope: 'ui' };
    }
    return { authorized: false };
  }

  public verifyUiWebSocketUpgrade(
    req: IncomingMessage,
  ): { authorized: true; token: string; expiresAtMs: number } | { authorized: false } {
    const { token: subprotoToken, hasV1Protocol } = extractWsSubprotocolToken(req);
    if (hasV1Protocol && subprotoToken) {
      const match = this.matchActiveUiSession(subprotoToken);
      if (match) {
        return { authorized: true, token: match.token, expiresAtMs: match.expiresAtMs };
      }
    }
    const bearer = extractBearerHeaderToken(req);
    if (bearer !== undefined) {
      const match = this.matchActiveUiSession(bearer);
      if (match) {
        return { authorized: true, token: match.token, expiresAtMs: match.expiresAtMs };
      }
    }
    return { authorized: false };
  }

  public isUiSessionActive(token: string): boolean {
    this.evictExpired();
    const expiresAtMs = this.uiSessions.get(token);
    return expiresAtMs !== undefined && Date.now() < expiresAtMs;
  }

  private verifyUiToken(candidate: string): boolean {
    return this.matchActiveUiSession(candidate) !== undefined;
  }

  private matchActiveUiSession(
    candidate: string,
  ): { token: string; expiresAtMs: number } | undefined {
    this.evictExpired();
    let matched: { token: string; expiresAtMs: number } | undefined;
    for (const [activeUiToken, expiresAtMs] of this.uiSessions.entries()) {
      if (isTokenEqualConstantTime(activeUiToken, candidate)) {
        matched = { token: activeUiToken, expiresAtMs };
      }
    }
    return matched;
  }

  private evictExpired(): void {
    const now = Date.now();
    for (const [code, expires] of Array.from(this.bootstrapCodes.entries())) {
      if (now >= expires) {
        this.bootstrapCodes.delete(code);
      }
    }
    for (const [token, expires] of Array.from(this.uiSessions.entries())) {
      if (now >= expires) {
        this.uiSessions.delete(token);
        this.onUiSessionInvalidated?.(token);
      }
    }
  }
}
