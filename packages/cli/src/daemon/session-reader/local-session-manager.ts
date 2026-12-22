import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SecretRedactor } from '../../engines/secret-redactor.js';
import type {
  LocalCorrelatedFirewallCall,
  LocalSessionDetail,
  LocalSessionProvider,
  LocalSessionReaderStatus,
  LocalSessionSummary,
  LocalSubscriptionUsage,
  LocalTaskStep,
  SessionRecord,
  StoredRpcEventRecord,
} from '../../shared/ipc-protocol.js';
import type { LocalSessionReaderSettings } from '../visor-settings.js';
import { AntigravitySessionIndex } from './antigravity-reader.js';
import { ClaudeDesktopMetaCache } from './claude-desktop-meta.js';
import { ClaudeSessionIndex } from './claude-reader.js';
import { CodexSessionIndex } from './codex-reader.js';
import type { SessionScanProgress } from './scan-progress.js';
import { type SourceUsage, summarizeWeek } from './usage-week.js';

const MAX_RETURNED_SUMMARIES = 100;
const STEP_CORRELATION_PRE_WINDOW_MS = 5_000;
const STEP_CORRELATION_POST_WINDOW_MS = 45_000;
const STEP_CORRELATION_CLOSE_MS = 2_000;

export interface SessionReaderRoots {
  claudeProjectsDir?: string;
  claudeDesktopDir?: string;
  codexHomeDir?: string;
  antigravityBrainDir?: string;
}

export function resolveSessionReaderRoots(
  env: NodeJS.ProcessEnv = process.env,
  explicitRoots?: SessionReaderRoots,
  platform: NodeJS.Platform = process.platform,
): SessionReaderRoots {
  const envClaudeProjects = env.CTX_VISOR_CLAUDE_PROJECTS_DIR?.trim();
  const envClaudeDesktop = env.CTX_VISOR_CLAUDE_DESKTOP_DIR?.trim();
  const envCodexHome = env.CTX_VISOR_CODEX_HOME_DIR?.trim();
  const envAntigravityBrain = env.CTX_VISOR_ANTIGRAVITY_BRAIN_DIR?.trim();

  if (
    explicitRoots ||
    envClaudeProjects ||
    envClaudeDesktop ||
    envCodexHome ||
    envAntigravityBrain
  ) {
    return {
      claudeProjectsDir:
        explicitRoots?.claudeProjectsDir ??
        (envClaudeProjects ? resolve(envClaudeProjects) : undefined),
      claudeDesktopDir:
        explicitRoots?.claudeDesktopDir ??
        (envClaudeDesktop ? resolve(envClaudeDesktop) : undefined),
      codexHomeDir:
        explicitRoots?.codexHomeDir ?? (envCodexHome ? resolve(envCodexHome) : undefined),
      antigravityBrainDir:
        explicitRoots?.antigravityBrainDir ??
        (envAntigravityBrain ? resolve(envAntigravityBrain) : undefined),
    };
  }

  // Never fall back to developer home directories under Vitest unless roots were explicitly injected.
  if (env.VITEST || process.env.VITEST) {
    return {};
  }

  const userHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const claudeConfigRoot = env.CLAUDE_CONFIG_DIR?.trim()
    ? resolve(env.CLAUDE_CONFIG_DIR.trim())
    : join(userHome, '.claude');
  const codexRoot = env.CODEX_HOME?.trim()
    ? resolve(env.CODEX_HOME.trim())
    : join(userHome, '.codex');
  const antigravityBrainDir = join(userHome, '.gemini', 'antigravity', 'brain');

  let claudeDesktopDir: string;
  if (platform === 'darwin') {
    claudeDesktopDir = join(userHome, 'Library', 'Application Support', 'Claude');
  } else if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || join(userHome, 'AppData', 'Roaming');
    claudeDesktopDir = join(appData, 'Claude');
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(userHome, '.config');
    claudeDesktopDir = join(xdgConfig, 'Claude');
  }

  return {
    claudeProjectsDir: join(claudeConfigRoot, 'projects'),
    claudeDesktopDir,
    codexHomeDir: codexRoot,
    antigravityBrainDir,
  };
}

export interface SessionScanOptions {
  settings: LocalSessionReaderSettings;
  knownServers: ReadonlySet<string>;
  redactor: SecretRedactor;
  /** Read whenever results are published, so calls made during a long scan are matched too. */
  readFirewallData: () => {
    recentEvents: readonly StoredRpcEventRecord[];
    proxySessions: readonly SessionRecord[];
  };
  nowMs?: number;
}

type ProxyClientFamily = 'claude' | 'codex' | 'antigravity' | 'any';

interface PairedFirewallCall extends LocalCorrelatedFirewallCall {
  timestampMs: number;
  clientFamily: ProxyClientFamily;
  claimed: boolean;
}

function classifyProxyClientFamily(clientName?: string | null): ProxyClientFamily {
  if (!clientName) {
    return 'any';
  }
  const lower = clientName.toLowerCase();
  if (lower.startsWith('local-agent-mode') || lower.includes('claude')) {
    return 'claude';
  }
  if (lower.includes('codex')) {
    return 'codex';
  }
  if (
    lower.includes('antigravity') ||
    lower === 'agy' ||
    lower.startsWith('agy-') ||
    lower.startsWith('agy_')
  ) {
    return 'antigravity';
  }
  return 'any';
}

type SourceFamily = LocalSubscriptionUsage['source'];

function providerFamily(provider: LocalSessionProvider): SourceFamily {
  if (provider === 'codex') {
    return 'codex';
  }
  if (provider === 'antigravity') {
    return 'antigravity';
  }
  return 'claude';
}

export function buildPairedFirewallCalls(
  events: readonly StoredRpcEventRecord[],
  sessions: readonly SessionRecord[],
): PairedFirewallCall[] {
  const sessionClientById = new Map<string, ProxyClientFamily>();
  for (const s of sessions) {
    sessionClientById.set(s.sessionId, classifyProxyClientFamily(s.clientName));
  }

  const asc = [...events].sort((a, b) => a.id - b.id);
  const openRequests = new Map<string, PairedFirewallCall>();
  const paired: PairedFirewallCall[] = [];

  for (const evt of asc) {
    const isToolTraffic =
      evt.method === 'tools/call' ||
      evt.method === 'resources/read' ||
      evt.method === 'prompts/get' ||
      evt.toolName !== null;
    if (!isToolTraffic) {
      continue;
    }

    const pairKey =
      evt.sessionId && evt.rpcId !== undefined && evt.rpcId !== null
        ? `${evt.sessionId}\0${evt.serverName}\0${JSON.stringify(evt.rpcId)}`
        : null;

    if (evt.direction === 'agent_to_server') {
      const ts = Date.parse(evt.createdAt);
      const call: PairedFirewallCall = {
        eventId: evt.id,
        responseEventId: null,
        serverName: evt.serverName,
        toolName: evt.toolName ?? evt.method ?? 'call',
        mcpTokens: evt.exactTokens,
        latencyMs: evt.latencyMs,
        blocked: evt.blocked,
        policyReason: evt.policyReason,
        redactionCount: evt.redactionCount,
        redactionPlaceholders: Array.from(new Set(evt.redactionHits.map((h) => h.placeholder))),
        createdAt: evt.createdAt,
        timestampMs: Number.isFinite(ts) ? ts : 0,
        clientFamily: evt.sessionId ? (sessionClientById.get(evt.sessionId) ?? 'any') : 'any',
        claimed: false,
      };
      paired.push(call);
      if (pairKey) {
        openRequests.set(pairKey, call);
      }
      continue;
    }

    if (pairKey) {
      const reqCall = openRequests.get(pairKey);
      if (reqCall) {
        openRequests.delete(pairKey);
        reqCall.responseEventId = evt.id;
        reqCall.mcpTokens += evt.exactTokens;
        if (evt.latencyMs !== null) {
          reqCall.latencyMs = evt.latencyMs;
        }
        if (evt.blocked) {
          reqCall.blocked = true;
          reqCall.policyReason = evt.policyReason ?? reqCall.policyReason;
        }
        reqCall.redactionCount += evt.redactionCount;
        if (evt.redactionHits.length > 0) {
          const set = new Set([
            ...reqCall.redactionPlaceholders,
            ...evt.redactionHits.map((h) => h.placeholder),
          ]);
          reqCall.redactionPlaceholders = Array.from(set);
        }
        continue;
      }
    }

    const ts = Date.parse(evt.createdAt);
    paired.push({
      eventId: evt.id,
      responseEventId: evt.id,
      serverName: evt.serverName,
      toolName: evt.toolName ?? evt.method ?? 'response',
      mcpTokens: evt.exactTokens,
      latencyMs: evt.latencyMs,
      blocked: evt.blocked,
      policyReason: evt.policyReason,
      redactionCount: evt.redactionCount,
      redactionPlaceholders: Array.from(new Set(evt.redactionHits.map((h) => h.placeholder))),
      createdAt: evt.createdAt,
      timestampMs: Number.isFinite(ts) ? ts : 0,
      clientFamily: evt.sessionId ? (sessionClientById.get(evt.sessionId) ?? 'any') : 'any',
      claimed: false,
    });
  }

  return paired;
}

/** An MCP step from a transcript that may still get a firewall call. */
interface OpenMcpStep {
  step: LocalTaskStep;
  family: ProxyClientFamily;
  startMs: number;
  /** Equal to `startMs` while the step has no result. */
  endMs: number;
  hasEnded: boolean;
  serverName: string;
  /** Every recent call to a tool of this name, on any server. */
  sameTool: PairedFirewallCall[];
}

function mayBelongTo(open: OpenMcpStep, call: PairedFirewallCall): boolean {
  return (
    (call.clientFamily === 'any' || call.clientFamily === open.family) &&
    (!open.serverName || call.serverName.toLowerCase() === open.serverName)
  );
}

function claimCall(step: LocalTaskStep, paired: PairedFirewallCall): void {
  paired.claimed = true;
  const { timestampMs: _timestampMs, clientFamily: _clientFamily, claimed: _claimed, ...call } =
    paired;
  step.firewallCall = call;
}

function claimNearestCall(open: OpenMcpStep, closeOnly: boolean): void {
  const { startMs, endMs } = open;
  const minMs = startMs - (closeOnly ? STEP_CORRELATION_CLOSE_MS : STEP_CORRELATION_PRE_WINDOW_MS);
  const maxMs = closeOnly
    ? startMs + STEP_CORRELATION_CLOSE_MS
    : endMs + STEP_CORRELATION_POST_WINDOW_MS;

  let bestCall: PairedFirewallCall | undefined;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const call of open.sameTool) {
    if (
      call.claimed ||
      call.timestampMs < minMs ||
      call.timestampMs > maxMs ||
      !mayBelongTo(open, call)
    ) {
      continue;
    }
    const familyPenalty = call.clientFamily === open.family ? 0 : 1_500;
    const score = Math.abs(call.timestampMs - startMs) + familyPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestCall = call;
    }
  }
  if (bestCall) {
    claimCall(open.step, bestCall);
  }
}

interface ScannedSource {
  family: SourceFamily;
  progress: SessionScanProgress;
  steps: Generator<void, void>;
  state: 'running' | 'done' | 'failed';
}

interface SharedScanInput {
  knownServers: ReadonlySet<string>;
  redactor: SecretRedactor;
  nowMs: number;
  detailsById: Map<string, LocalSessionDetail>;
  progress: SessionScanProgress;
}

function stripSummary(detail: LocalSessionDetail): LocalSessionSummary {
  const { tasks: _tasks, modelUsage: _modelUsage, ...summary } = detail;
  return summary;
}

export class LocalSessionManager {
  private readonly roots: SessionReaderRoots;
  private readonly desktopMetaCache = new ClaudeDesktopMetaCache();
  private readonly claudeIndex = new ClaudeSessionIndex();
  private readonly codexIndex = new CodexSessionIndex();
  private readonly antigravityIndex = new AntigravitySessionIndex();
  private detailsById = new Map<string, LocalSessionDetail>();
  private summaries: LocalSessionSummary[] = [];
  private readonly usageBySource = new Map<SourceFamily, LocalSubscriptionUsage>();
  private lastScannedAt: string | null = null;
  private scanProgress: LocalSessionReaderStatus['scanProgress'] = null;
  private scanEpoch = 0;
  private publishPartial: (() => void) | null = null;
  private claudeDetected = false;
  private codexDetected = false;
  private antigravityDetected = false;

  public constructor(roots: SessionReaderRoots) {
    this.roots = roots;
    this.refreshSourceDetection();
  }

  /** Forgets everything, including the sessions already published. */
  public clear(): void {
    this.cancelScan();
    this.dropIndexes();
    this.detailsById = new Map();
    this.summaries = [];
    this.usageBySource.clear();
    this.lastScannedAt = null;
  }

  /** Makes the next scan read every file again. Published sessions stay until it replaces them. */
  public dropIndexes(): void {
    this.cancelScan();
    this.desktopMetaCache.clear();
    this.claudeIndex.clear();
    this.codexIndex.clear();
    this.antigravityIndex.clear();
  }

  /** A running scan stops at its next step. What it has read so far is kept for the next one. */
  public cancelScan(): void {
    this.scanEpoch += 1;
    this.scanProgress = null;
    this.publishPartial = null;
  }

  /** Stops a running scan and drops the sessions of every source that is turned off. */
  public applySettings(settings: LocalSessionReaderSettings): void {
    this.cancelScan();
    this.dropDisabledSources(settings);
  }

  private dropDisabledSources(settings: LocalSessionReaderSettings): void {
    if (!settings.enabled) {
      this.clear();
      return;
    }
    if (!settings.claude) {
      this.desktopMetaCache.clear();
      this.claudeIndex.clear();
      this.usageBySource.delete('claude');
    }
    if (!settings.codex) {
      this.codexIndex.clear();
      this.usageBySource.delete('codex');
    }
    if (!settings.antigravity) {
      this.antigravityIndex.clear();
      this.usageBySource.delete('antigravity');
    }
    const isSourceOn = ({ provider }: LocalSessionSummary) => settings[providerFamily(provider)];
    this.detailsById = new Map(
      Array.from(this.detailsById).filter(([, detail]) => isSourceOn(detail)),
    );
    this.summaries = this.summaries.filter(isSourceOn);
  }

  /**
   * One scan, split into steps of a few milliseconds. Calling this replaces the scan that is
   * running. The result is published at the end; `publishProgress` shows what is ready before that.
   * Returns false when another scan or a reset took over.
   */
  public scanSteps(options: SessionScanOptions): Generator<void, boolean> {
    this.cancelScan();
    // Taken now, not at the first step: a scan replaced before it even started must not run, or it
    // would fill the indexes using the settings and redaction rules it was created with.
    return this.runScan(options, this.scanEpoch);
  }

  private *runScan(options: SessionScanOptions, epoch: number): Generator<void, boolean> {
    if (this.scanEpoch !== epoch) {
      return false;
    }
    this.refreshSourceDetection();
    this.dropDisabledSources(options.settings);
    if (!options.settings.enabled) {
      return true;
    }

    const nowMs = options.nowMs ?? Date.now();
    const found = new Map<string, LocalSessionDetail>();
    const { knownServers, redactor, settings } = options;
    const createSource = (
      family: ScannedSource['family'],
      scan: (input: SharedScanInput) => Generator<void, void>,
    ): ScannedSource => {
      const progress: SessionScanProgress = { filesStarted: 0, filesTotal: null };
      const input = { knownServers, redactor, nowMs, detailsById: found, progress };
      return { family, progress, steps: scan.call(this, input), state: 'running' };
    };
    const sources = [
      createSource('claude', this.scanClaude),
      createSource('codex', this.scanCodex),
      createSource('antigravity', this.scanAntigravity),
    ].filter(({ family }) => settings[family]);

    // A source that is not finished, or failed, still shows what it had before.
    const previous = this.detailsById;
    const collectDetails = () => {
      const kept = new Set(sources.filter((s) => s.state !== 'done').map((s) => s.family));
      const old = Array.from(previous).filter(([, d]) => kept.has(providerFamily(d.provider)));
      return new Map([...old, ...found]);
    };
    this.publishPartial = () => {
      this.publish(collectDetails(), options.readFirewallData());
      const isListing = sources.some((s) => s.state === 'running' && s.progress.filesTotal === null);
      this.scanProgress = {
        filesStarted: sources.reduce((sum, s) => sum + s.progress.filesStarted, 0),
        filesTotal: isListing
          ? null
          : sources.reduce((sum, s) => sum + (s.progress.filesTotal ?? 0), 0),
      };
    };

    // Taking turns gets the newest sessions of every source on screen first.
    while (sources.some((source) => source.state === 'running')) {
      for (const source of sources) {
        if (source.state !== 'running') {
          continue;
        }
        try {
          if (source.steps.next().done) {
            source.state = 'done';
          }
        } catch {
          // One unreadable source must not hide the others.
          source.state = 'failed';
        }
        yield;
        if (this.scanEpoch !== epoch) {
          return false;
        }
      }
    }

    this.publishPartial = null;
    this.scanProgress = null;
    this.publish(collectDetails(), options.readFirewallData());
    this.lastScannedAt = new Date(nowMs).toISOString();
    return true;
  }

  /** Publishes the sessions the running scan has finished so far, next to the previous results. */
  public publishProgress(): void {
    this.publishPartial?.();
  }

  private *scanClaude(shared: SharedScanInput): Generator<void, void> {
    const desktop = yield* this.desktopMetaCache.scanSteps(
      this.roots.claudeDesktopDir,
      shared.redactor,
    );
    const usage = yield* this.claudeIndex.scanSteps({
      ...shared,
      claudeProjectsDir: this.roots.claudeProjectsDir,
      desktopByCliSessionId: desktop.byCliSessionId,
      desktopAllSessions: desktop.allSessions,
      deletedSessionIds: desktop.deletedSessionIds,
    });
    this.claudeDetected ||= usage !== null;
    this.setUsage('claude', usage, shared.nowMs);
  }

  private *scanCodex(shared: SharedScanInput): Generator<void, void> {
    const usage = yield* this.codexIndex.scanSteps({
      ...shared,
      codexHomeDir: this.roots.codexHomeDir,
    });
    this.codexDetected ||= usage !== null;
    this.setUsage('codex', usage, shared.nowMs);
  }

  private *scanAntigravity(shared: SharedScanInput): Generator<void, void> {
    const usage = yield* this.antigravityIndex.scanSteps({
      ...shared,
      antigravityBrainDir: this.roots.antigravityBrainDir,
    });
    this.antigravityDetected ||= usage !== null;
    this.setUsage('antigravity', usage, shared.nowMs);
  }

  private setUsage(source: SourceFamily, usage: SourceUsage | null, nowMs: number): void {
    if (usage) {
      this.usageBySource.set(source, summarizeWeek(source, usage, nowMs));
    } else {
      this.usageBySource.delete(source);
    }
  }

  private publish(
    details: Map<string, LocalSessionDetail>,
    firewall: ReturnType<SessionScanOptions['readFirewallData']>,
  ): void {
    // Correlate MCP steps across non-archived local transcripts with live ctx-visor firewall events.
    const activeDetails = Array.from(details.values()).filter((d) => !d.isArchived);
    const pairedCalls = buildPairedFirewallCalls(firewall.recentEvents, firewall.proxySessions);
    this.correlateStepsWithFirewall(activeDetails, pairedCalls);

    activeDetails.sort((a, b) => {
      if (a.status !== b.status) {
        return a.status === 'working' ? -1 : 1;
      }
      if (a.isActiveAccount !== b.isActiveAccount) {
        return a.isActiveAccount ? -1 : 1;
      }
      return b.lastActivityAt.localeCompare(a.lastActivityAt);
    });

    this.detailsById = details;
    this.summaries = activeDetails.slice(0, MAX_RETURNED_SUMMARIES).map(stripSummary);
  }

  public getStatus(settings: LocalSessionReaderSettings): LocalSessionReaderStatus {
    return {
      enabled: settings.enabled,
      claudeEnabled: settings.claude,
      codexEnabled: settings.codex,
      antigravityEnabled: settings.antigravity,
      claudeDetected: this.claudeDetected,
      codexDetected: this.codexDetected,
      antigravityDetected: this.antigravityDetected,
      indexedSessionsCount: this.summaries.length,
      lastScannedAt: this.lastScannedAt,
      scanProgress: this.scanProgress,
    };
  }

  public listSummaries(): LocalSessionSummary[] {
    return this.summaries;
  }

  /** Use of each subscription in the last seven days; only sources that were read to the end. */
  public listUsage(): LocalSubscriptionUsage[] {
    const order: readonly SourceFamily[] = ['claude', 'codex', 'antigravity'];
    return order.flatMap((source) => this.usageBySource.get(source) ?? []);
  }

  public getSessionDetail(sessionId: string): LocalSessionDetail | undefined {
    return this.detailsById.get(sessionId);
  }

  private refreshSourceDetection(): void {
    this.claudeDetected = Boolean(
      (this.roots.claudeProjectsDir && existsSync(this.roots.claudeProjectsDir)) ||
        (this.roots.claudeDesktopDir && existsSync(this.roots.claudeDesktopDir)),
    );
    this.codexDetected = Boolean(
      this.roots.codexHomeDir && existsSync(this.roots.codexHomeDir),
    );
    this.antigravityDetected = Boolean(
      this.roots.antigravityBrainDir && existsSync(this.roots.antigravityBrainDir),
    );
  }

  private correlateStepsWithFirewall(
    details: readonly LocalSessionDetail[],
    pairedCalls: PairedFirewallCall[],
  ): void {
    // Only recent calls are kept, so nearly all of a long history can be left alone.
    const callsByTool = new Map<string, PairedFirewallCall[]>();
    for (const call of pairedCalls) {
      const toolName = call.toolName.toLowerCase();
      callsByTool.set(toolName, [...(callsByTool.get(toolName) ?? []), call]);
    }
    const callTimes = pairedCalls.map((call) => call.timestampMs);
    const minCallMs = Math.min(...callTimes);
    const maxCallMs = Math.max(...callTimes);
    const mayMatch = (startMs: number, endMs: number) =>
      startMs - STEP_CORRELATION_PRE_WINDOW_MS <= maxCallMs &&
      endMs + STEP_CORRELATION_POST_WINDOW_MS >= minCallMs;

    const affected = details.filter(
      (detail) =>
        detail.measuredMcpCallCount > 0 ||
        Date.parse(detail.lastActivityAt) + STEP_CORRELATION_POST_WINDOW_MS >= minCallMs,
    );
    const openSteps: OpenMcpStep[] = [];
    for (const detail of affected) {
      const family = providerFamily(detail.provider);
      // Oldest to newest, so sequential calls claim matching events in order.
      for (const task of [...detail.tasks].reverse()) {
        for (const step of task.steps) {
          // The same details are matched again on every publish, always from scratch.
          step.firewallCall = null;
          const sameTool =
            step.kind === 'mcp' ? callsByTool.get(step.toolName.toLowerCase()) : undefined;
          if (!sameTool) {
            continue;
          }
          const startMs = Date.parse(step.startedAt);
          const parsedEndMs = step.endedAt ? Date.parse(step.endedAt) : Number.NaN;
          const hasEnded = Number.isFinite(parsedEndMs);
          const endMs = hasEnded ? parsedEndMs : startMs;
          if (Number.isFinite(startMs) && mayMatch(startMs, endMs)) {
            openSteps.push({
              step,
              family,
              startMs,
              endMs,
              hasEnded,
              serverName: (step.serverName ?? '').toLowerCase(),
              sameTool,
            });
          }
        }
      }
    }

    // The surest evidence first: a call made while a finished step was running. When several steps
    // were, the one that ended first had the least time left to make it.
    const finishedSteps = openSteps
      .filter((open) => open.hasEnded)
      .sort((a, b) => a.endMs - b.endMs);
    for (const call of [...pairedCalls].sort((a, b) => a.timestampMs - b.timestampMs)) {
      const running = finishedSteps.filter(
        (open) =>
          !open.step.firewallCall &&
          open.startMs <= call.timestampMs &&
          call.timestampMs <= open.endMs &&
          open.sameTool.includes(call) &&
          mayBelongTo(open, call),
      );
      const owner = running.find((open) => open.family === call.clientFamily) ?? running[0];
      if (owner) {
        claimCall(owner.step, call);
      }
    }

    // Then close matches, then the wide window (calls held for approval arrive late). Otherwise an
    // early step whose own event is gone would take the event of a later call to the same tool.
    for (const closeOnly of [true, false]) {
      for (const open of openSteps) {
        if (!open.step.firewallCall) {
          claimNearestCall(open, closeOnly);
        }
      }
    }

    for (const detail of affected) {
      for (const task of detail.tasks) {
        const mcpSteps = task.steps.filter((step) => step.kind === 'mcp');
        const calls = mcpSteps.flatMap((step) => (step.firewallCall ? [step.firewallCall] : []));
        task.mcpCallCount = mcpSteps.length;
        task.mcpTokens = calls.reduce((sum, call) => sum + call.mcpTokens, 0);
        task.blockedCount = calls.filter((call) => call.blocked).length;
        task.redactionCount = calls.reduce((sum, call) => sum + call.redactionCount, 0);
      }
      detail.mcpCallCount = detail.tasks.reduce((sum, t) => sum + t.mcpCallCount, 0);
      detail.measuredMcpCallCount = detail.tasks.reduce(
        (sum, t) => sum + t.steps.filter((step) => step.firewallCall).length,
        0,
      );
      detail.mcpTokens = detail.tasks.reduce((sum, t) => sum + t.mcpTokens, 0);
      detail.blockedCount = detail.tasks.reduce((sum, t) => sum + t.blockedCount, 0);
      detail.redactionCount = detail.tasks.reduce((sum, t) => sum + t.redactionCount, 0);
    }
  }
}
