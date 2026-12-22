import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import type { ApprovalResolution } from '../proxy/stdio-proxy.js';
import type {
  LocalSessionDetail,
  LocalSessionReaderStatus,
  LocalSessionSummary,
  LocalSubscriptionUsage,
  PendingApprovalItem,
  ServerSummaryRecord,
  StoredRpcEventRecord,
  StudioSnapshot,
} from '../shared/ipc-protocol.js';
import type { PolicyConfig } from '../shared/protocol.js';
import {
  type DaemonAuthManager,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
} from './security.js';

const MAX_JSON_BODY_BYTES = 256 * 1024;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

interface LocalSessionsResult {
  status: LocalSessionReaderStatus;
  sessions: LocalSessionSummary[];
  usage: LocalSubscriptionUsage[];
}

export interface DaemonHttpController {
  readonly boundPort: number;
  readonly authManager: DaemonAuthManager;
  readonly version: string;
  readonly startedAt: string;
  readonly uiDistDir: string | undefined;
  noteAuthenticatedActivity(): void;
  getActiveSessionCount(): number;
  getSnapshot(): StudioSnapshot;
  listEvents(options: {
    limit?: number;
    beforeId?: number;
    serverName?: string;
  }): StoredRpcEventRecord[];
  getPolicies(): PolicyConfig;
  replacePolicies(
    rawInput: unknown,
  ): { ok: true; policies: PolicyConfig } | { ok: false; error: string };
  toggleTools(input: {
    serverName: string;
    updates: Array<{ toolName: string; enabled: boolean }>;
    muteUnused?: boolean;
  }):
    | { ok: true; policies: PolicyConfig; server?: ServerSummaryRecord }
    | { ok: false; status: 400 | 409; error: string };
  toggleServer(input: {
    serverName: string;
    enabled: boolean;
    enableAllTools?: boolean;
  }):
    | { ok: true; policies: PolicyConfig; server?: ServerSummaryRecord }
    | { ok: false; status: 400 | 409; error: string };
  getLocalSessions(): Promise<LocalSessionsResult>;
  getLocalSessionDetail(sessionId: string): Promise<LocalSessionDetail | undefined>;
  configureLocalSessionReader(input: {
    enabled?: boolean;
    claude?: boolean;
    codex?: boolean;
    antigravity?: boolean;
  }): Promise<LocalSessionsResult>;
  rescanLocalSessions(): Promise<LocalSessionsResult>;
  listPendingApprovals(): PendingApprovalItem[];
  resolveApproval(requestId: string, resolution: ApprovalResolution): boolean;
  killSession(sessionId: string, reason?: string): boolean;
  requestShutdown(): void;
}

function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  setSecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(`${JSON.stringify(body)}\n`);
}

async function readJsonBodyOrSendError(
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body = await new Promise<unknown>((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let aborted = false;

      req.on('data', (chunk: Buffer) => {
        if (aborted) {
          return;
        }
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          aborted = true;
          rejectBody(new Error('PAYLOAD_TOO_LARGE'));
          req.resume();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (aborted) {
          return;
        }
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) {
          resolveBody({});
          return;
        }
        try {
          resolveBody(JSON.parse(text));
        } catch {
          rejectBody(new Error('INVALID_JSON'));
        }
      });

      req.on('error', (err) => {
        if (!aborted) {
          aborted = true;
          rejectBody(err);
        }
      });
    });

    return { ok: true, body };
  } catch (err: unknown) {
    const code = err instanceof Error ? err.message : '';
    sendJson(res, code === 'PAYLOAD_TOO_LARGE' ? 413 : 400, {
      error: code === 'PAYLOAD_TOO_LARGE' ? 'Request payload too large.' : 'Invalid JSON body.',
    });
    return { ok: false };
  }
}

function isCanonicalPathInsideRoot(canonicalRoot: string, targetPath: string): boolean {
  try {
    const canonicalTarget = realpathSync(targetPath);
    return (
      canonicalTarget === canonicalRoot || canonicalTarget.startsWith(`${canonicalRoot}${sep}`)
    );
  } catch {
    return false;
  }
}

function serveStaticAsset(
  res: ServerResponse,
  uiDistDir: string | undefined,
  pathname: string,
  boundPort: number,
): void {
  if (!uiDistDir || !existsSync(uiDistDir)) {
    sendJson(res, 404, { error: 'Web Studio static bundle not found.' });
    return;
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(resolve(uiDistDir));
  } catch {
    sendJson(res, 404, { error: 'Web Studio static bundle not found.' });
    return;
  }

  const relativeTarget = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const candidatePath = resolve(canonicalRoot, relativeTarget);

  if (candidatePath !== canonicalRoot && !candidatePath.startsWith(`${canonicalRoot}${sep}`)) {
    sendJson(res, 403, { error: 'Forbidden path.' });
    return;
  }

  let fileToServe = candidatePath;
  let servingHashedAsset = relativeTarget.startsWith('assets/');

  try {
    const st = statSync(fileToServe);
    if (!st.isFile()) {
      fileToServe = resolve(canonicalRoot, 'index.html');
      servingHashedAsset = false;
    }
  } catch {
    if (extname(relativeTarget)) {
      sendJson(res, 404, { error: 'Asset not found.' });
      return;
    }
    fileToServe = resolve(canonicalRoot, 'index.html');
    servingHashedAsset = false;
  }

  if (!existsSync(fileToServe) || !isCanonicalPathInsideRoot(canonicalRoot, fileToServe)) {
    sendJson(res, 403, { error: 'Forbidden asset path.' });
    return;
  }

  const ext = extname(fileToServe).toLowerCase();
  const contentType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const content = readFileSync(fileToServe);

  setSecurityHeaders(res);
  if (ext === '.html') {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; connect-src 'self' ws://127.0.0.1:${boundPort}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    );
  } else if (servingHashedAsset) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  } else {
    res.setHeader('Cache-Control', 'no-cache');
  }
  res.setHeader('Content-Type', contentType);
  res.statusCode = 200;
  res.end(content);
}

export async function handleDaemonHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  controller: DaemonHttpController,
): Promise<void> {
  if (!isAllowedLoopbackHost(req.headers.host, controller.boundPort)) {
    sendJson(res, 403, { error: 'Forbidden Host header.' });
    return;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${controller.boundPort}`);
  } catch {
    sendJson(res, 400, { error: 'Malformed request URL.' });
    return;
  }

  // Compare the parsed path, not `req.url`: `/x/../api/` is routed as `/api/` too.
  const pathname = parsedUrl.pathname;
  if (
    (MUTATING_METHODS.has(method) || pathname.startsWith('/api/')) &&
    !isAllowedLoopbackOrigin(req.headers.origin, controller.boundPort, { requireOrigin: false })
  ) {
    sendJson(res, 403, { error: 'Forbidden Origin header.' });
    return;
  }

  if (!pathname.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }
    serveStaticAsset(res, controller.uiDistDir, pathname, controller.boundPort);
    return;
  }

  // Single-use UI bootstrap exchange: swaps a short-lived CLI-issued code for an in-memory UI token (zero cookies).
  if (method === 'POST' && pathname === '/api/ui-session/exchange') {
    if (!isAllowedLoopbackOrigin(req.headers.origin, controller.boundPort, { requireOrigin: true })) {
      sendJson(res, 403, { error: 'Loopback Origin header is required for UI session exchange.' });
      return;
    }
    const parsed = await readJsonBodyOrSendError(req, res);
    if (!parsed.ok) {
      return;
    }
    const code =
      typeof parsed.body === 'object' &&
      parsed.body !== null &&
      typeof (parsed.body as Record<string, unknown>).code === 'string'
        ? ((parsed.body as Record<string, unknown>).code as string).trim()
        : undefined;

    const exchanged = controller.authManager.exchangeBootstrapCodeForUiSession(code);
    if (!exchanged) {
      sendJson(res, 401, { error: 'Invalid or expired UI bootstrap code.' });
      return;
    }
    controller.noteAuthenticatedActivity();
    sendJson(res, 200, exchanged);
    return;
  }

  const auth = controller.authManager.verifyRestRequest(req);
  if (!auth.authorized) {
    sendJson(res, 401, { error: 'Unauthorized.' });
    return;
  }

  controller.noteAuthenticatedActivity();

  // Issuing bootstrap codes and shutting down the daemon are restricted strictly to master CLI credentials.
  if (method === 'POST' && pathname === '/api/ui-session/bootstrap') {
    if (auth.scope !== 'master') {
      sendJson(res, 403, { error: 'Master daemon credential required.' });
      return;
    }
    sendJson(res, 200, controller.authManager.issueOneTimeUiBootstrapCode());
    return;
  }

  if (method === 'POST' && pathname === '/api/shutdown') {
    if (auth.scope !== 'master') {
      sendJson(res, 403, { error: 'Master daemon credential required.' });
      return;
    }
    sendJson(res, 200, { ok: true });
    setImmediate(() => {
      controller.requestShutdown();
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/health') {
    const startedMs = Date.parse(controller.startedAt);
    sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      version: controller.version,
      startedAt: controller.startedAt,
      uptimeMs: Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0,
      activeSessions: controller.getActiveSessionCount(),
      pendingApprovals: controller.listPendingApprovals().length,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/snapshot') {
    sendJson(res, 200, controller.getSnapshot());
    return;
  }

  if (method === 'GET' && pathname === '/api/events') {
    const limitParam = parsedUrl.searchParams.get('limit');
    const beforeParam = parsedUrl.searchParams.get('beforeId');
    const serverParam = parsedUrl.searchParams.get('server') ?? undefined;
    const limit = limitParam ? Number(limitParam) : undefined;
    const beforeId = beforeParam ? Number(beforeParam) : undefined;

    sendJson(res, 200, {
      events: controller.listEvents({
        limit: Number.isFinite(limit) ? limit : undefined,
        beforeId: Number.isFinite(beforeId) ? beforeId : undefined,
        serverName: serverParam,
      }),
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/policies') {
    sendJson(res, 200, { policies: controller.getPolicies() });
    return;
  }

  if (method === 'PUT' && pathname === '/api/policies') {
    if (auth.scope !== 'master') {
      sendJson(res, 403, { error: 'Master daemon credential required to replace policies.' });
      return;
    }
    const parsed = await readJsonBodyOrSendError(req, res);
    if (!parsed.ok) {
      return;
    }
    const updated = controller.replacePolicies(parsed.body);
    if (!updated.ok) {
      sendJson(res, 400, { error: updated.error });
      return;
    }
    sendJson(res, 200, { ok: true, policies: updated.policies });
    return;
  }

  if (method === 'POST' && pathname === '/api/tools/toggle') {
    const parsed = await readJsonBodyOrSendError(req, res);
    if (!parsed.ok) {
      return;
    }
    const body = parsed.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'Expected JSON object.' });
      return;
    }

    const rec = body as Record<string, unknown>;
    const serverName = typeof rec.serverName === 'string' ? rec.serverName.trim() : '';
    if (!serverName || Buffer.byteLength(serverName, 'utf8') > 256) {
      sendJson(res, 400, { error: 'Valid serverName is required.' });
      return;
    }
    if (serverName === '*') {
      sendJson(res, 400, { error: 'Wildcard server identifiers are not permitted in tool toggles.' });
      return;
    }

    const muteUnused = rec.muteUnused === true;
    const updates: Array<{ toolName: string; enabled: boolean }> = [];
    if (typeof rec.toolName === 'string' && typeof rec.enabled === 'boolean') {
      const trimmed = rec.toolName.trim();
      if (trimmed) {
        updates.push({ toolName: trimmed, enabled: rec.enabled });
      }
    }
    if (Array.isArray(rec.tools)) {
      for (const item of rec.tools) {
        if (
          item &&
          typeof item === 'object' &&
          typeof (item as Record<string, unknown>).toolName === 'string' &&
          typeof (item as Record<string, unknown>).enabled === 'boolean'
        ) {
          const tName = ((item as Record<string, unknown>).toolName as string).trim();
          if (tName) {
            updates.push({
              toolName: tName,
              enabled: (item as Record<string, unknown>).enabled as boolean,
            });
          }
        }
      }
    }

    for (const entry of updates) {
      if (entry.toolName === '*' || Buffer.byteLength(entry.toolName, 'utf8') > 256) {
        sendJson(res, 400, {
          error: 'Wildcard or oversized tool identifiers are not permitted in tool toggles.',
        });
        return;
      }
    }

    if (!muteUnused && updates.length === 0) {
      sendJson(res, 400, { error: 'At least one tool toggle entry or muteUnused is required.' });
      return;
    }

    const outcome = controller.toggleTools({ serverName, updates, muteUnused });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { error: outcome.error });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      policies: outcome.policies,
      server: outcome.server,
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/servers/toggle') {
    const parsed = await readJsonBodyOrSendError(req, res);
    if (!parsed.ok) {
      return;
    }
    const body = parsed.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'Expected JSON object.' });
      return;
    }
    const rec = body as Record<string, unknown>;
    const serverName = typeof rec.serverName === 'string' ? rec.serverName.trim() : '';
    if (!serverName || serverName === '*' || Buffer.byteLength(serverName, 'utf8') > 256) {
      sendJson(res, 400, { error: 'Valid non-wildcard serverName is required.' });
      return;
    }
    if (typeof rec.enabled !== 'boolean') {
      sendJson(res, 400, { error: 'Boolean "enabled" field is required.' });
      return;
    }

    const outcome = controller.toggleServer({
      serverName,
      enabled: rec.enabled,
      enableAllTools: rec.enableAllTools === true,
    });
    if (!outcome.ok) {
      sendJson(res, outcome.status, { error: outcome.error });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      policies: outcome.policies,
      server: outcome.server,
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/local-sessions') {
    sendJson(res, 200, await controller.getLocalSessions());
    return;
  }

  if (method === 'POST' && pathname === '/api/local-sessions/config') {
    const parsed = await readJsonBodyOrSendError(req, res);
    if (!parsed.ok) {
      return;
    }
    const body = parsed.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'Expected JSON object.' });
      return;
    }
    const rec = body as Record<string, unknown>;
    const updated = await controller.configureLocalSessionReader({
      enabled: typeof rec.enabled === 'boolean' ? rec.enabled : undefined,
      claude: typeof rec.claude === 'boolean' ? rec.claude : undefined,
      codex: typeof rec.codex === 'boolean' ? rec.codex : undefined,
      antigravity: typeof rec.antigravity === 'boolean' ? rec.antigravity : undefined,
    });
    sendJson(res, 200, { ok: true, ...updated });
    return;
  }

  if (method === 'POST' && pathname === '/api/local-sessions/rescan') {
    sendJson(res, 200, { ok: true, ...(await controller.rescanLocalSessions()) });
    return;
  }

  const localSessionDetailMatch = /^\/api\/local-sessions\/([^/]+)$/.exec(pathname);
  if (method === 'GET' && localSessionDetailMatch?.[1]) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(localSessionDetailMatch[1]);
    } catch {
      sendJson(res, 400, { error: 'Invalid session identifier encoding.' });
      return;
    }
    const detail = await controller.getLocalSessionDetail(sessionId);
    if (!detail) {
      sendJson(res, 404, { error: 'Local session not found.' });
      return;
    }
    sendJson(res, 200, { session: detail });
    return;
  }

  if (method === 'GET' && pathname === '/api/approvals') {
    sendJson(res, 200, { approvals: controller.listPendingApprovals() });
    return;
  }

  const approvalMatch = /^\/api\/approvals\/([^/]+)\/resolve$/.exec(pathname);
  if (method === 'POST' && approvalMatch?.[1]) {
    let requestId: string;
    try {
      requestId = decodeURIComponent(approvalMatch[1]);
    } catch {
      sendJson(res, 400, { error: 'Invalid requestId encoding.' });
      return;
    }

    const parsed = await readJsonBodyOrSendError(req, res);
    if (!parsed.ok) {
      return;
    }
    const body = parsed.body;

    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      typeof (body as Record<string, unknown>).approved !== 'boolean'
    ) {
      sendJson(res, 400, { error: 'Boolean "approved" field is required.' });
      return;
    }

    const rec = body as Record<string, unknown>;
    const resolved = controller.resolveApproval(requestId, {
      approved: rec.approved as boolean,
      reason: typeof rec.reason === 'string' && rec.reason.trim() ? rec.reason.trim() : undefined,
    });

    if (!resolved) {
      sendJson(res, 404, { error: 'Approval request not found or already resolved.' });
      return;
    }

    sendJson(res, 200, { ok: true });
    return;
  }

  const killMatch = /^\/api\/sessions\/([^/]+)\/kill$/.exec(pathname);
  if (method === 'POST' && killMatch?.[1]) {
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(killMatch[1]);
    } catch {
      sendJson(res, 400, { error: 'Invalid sessionId encoding.' });
      return;
    }
    const killed = controller.killSession(sessionId, 'Terminated from Web Studio.');
    if (!killed) {
      sendJson(res, 404, { error: 'Active session not found.' });
      return;
    }
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: 'Endpoint not found.' });
}
