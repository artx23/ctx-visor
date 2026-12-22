import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { SecretRedactor } from '../../engines/secret-redactor.js';
import type {
  LocalPlanLimits,
  LocalSessionDetail,
  LocalSessionTask,
  LocalSessionTokenBreakdown,
  LocalTaskStep,
} from '../../shared/ipc-protocol.js';
import {
  type FileReadCursor,
  isSafeRegularFile,
  INGEST_PASS_BYTES,
  ingestJsonlFile,
  readIncrementalJsonlLines,
} from './incremental-jsonl.js';
import {
  addTokensMutable,
  asRecord,
  emptyTokenBreakdown,
  type ModelCall,
  ModelUsageTally,
  parseEffort,
  summarizeModelUsage,
  sumTokens,
  toNonNegInt,
} from './model-usage.js';
import type { SessionScanProgress } from './scan-progress.js';
import {
  clampEpochMs,
  deriveProjectName,
  estimateToolPayloadTokens,
  extractRedactedStepSummary,
  isBoilerplateContextMessage,
  parseEpochMs,
  parseMcpToolIdentifier,
  sanitizeIdentifierOrPath,
  sanitizeSessionTitle,
  toSafeIsoString,
} from './title-sanitizer.js';
import { type SessionUsage, type SourceUsage, withFilesOfWeek } from './usage-week.js';

const MAX_INDEXED_CODEX_FILES = 120;
const MAX_SCANNED_DIR_ENTRIES = 2_500;
const MAX_RETAINED_TASKS = 160;
const MAX_RETAINED_STEPS = 120;
const MAX_SEEN_RESPONSE_IDS = 2_500;
const OPEN_TURN_STALE_IDLE_MS = 90_000;

interface CodexMutableStep {
  stepId: string;
  callId: string;
  kind: 'mcp' | 'builtin';
  rawToolName: string;
  toolName: string;
  serverName: string | null;
  summary: string | null;
  startedAtMs: number;
  endedAtMs: number | null;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  isError: boolean;
}

interface CodexMutableTask {
  taskId: string;
  taskNumber: number;
  title: string;
  hasExplicitUserTitle: boolean;
  status: 'working' | 'completed' | 'aborted';
  startedAtMs: number;
  lastEventAtMs: number;
  endedAtMs: number | null;
  explicitDurationMs: number | null;
  hasAssistantReply: boolean;
  tokens: LocalSessionTokenBreakdown;
  steps: CodexMutableStep[];
}

interface CumulativeUsageSnapshot {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

interface CodexRolloutAccumulator {
  threadId: string;
  /** Set for a thread that another thread started: a subagent or an automatic review. */
  parentThreadId: string | null;
  /** Entries of such a thread before this one are copies from an earlier thread. */
  ownHistoryStart: number;
  filePath: string;
  cursor?: FileReadCursor;
  cwd: string | null;
  model: string | null;
  effort: string | null;
  originator: string | null;
  startedAtMs: number;
  lastActivityAtMs: number;
  firstPromptTitle: string;
  totalTaskCount: number;
  completedTurnsDurationMs: number;
  usesPerResponseRecords: boolean;
  lastCumulative: CumulativeUsageSnapshot;
  modelUsage: ModelUsageTally;
  limits: LocalPlanLimits | null;
  seenResponseIds: Map<string, { taskNumber: number; call: ModelCall }>;
  tokens: LocalSessionTokenBreakdown;
  tasks: CodexMutableTask[];
  openStepByCallId: Map<string, { taskNumber: number; stepIdx: number }>;
  syntheticRespSeq: number;
}

function extractThreadIdFromFilename(filePath: string): string {
  const base = basename(filePath, '.jsonl');
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
  return uuidMatch?.[1] ?? base;
}

function* collectCodexRolloutFiles(
  dir: string,
  depth: number,
  budget: { visited: number },
  out: Array<{ filePath: string; mtimeMs: number }>,
): Generator<void, void> {
  if (depth > 5 || budget.visited >= MAX_SCANNED_DIR_ENTRIES) {
    return;
  }
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (depth === 0) {
      // Fails the scan, which keeps what this source had before.
      throw error;
    }
    return;
  }

  // Folders (YYYY/MM/DD) and rollout files are named by date. Newest first, so a long history
  // uses up the scan budget on old sessions, never on current ones.
  entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));

  for (const entry of entries) {
    budget.visited += 1;
    if (budget.visited > MAX_SCANNED_DIR_ENTRIES) {
      return;
    }
    if (entry.isSymbolicLink()) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield;
      yield* collectCodexRolloutFiles(full, depth + 1, budget, out);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      try {
        const lst = lstatSync(full);
        if (!lst.isSymbolicLink() && lst.isFile() && lst.size > 0) {
          out.push({ filePath: full, mtimeMs: lst.mtimeMs });
        }
      } catch {
        // Ignore vanished file.
      }
      yield;
    }
  }
}

function readPlanLimits(
  raw: unknown,
  tsMs: number,
  redactor: SecretRedactor,
): LocalPlanLimits | null {
  const limits = asRecord(raw);
  // Any other id is a limit of a single feature or model, not of the plan.
  if (!limits || (limits.limit_id ?? 'codex') !== 'codex') {
    return null;
  }
  const windows = [limits.primary, limits.secondary].flatMap((value) => {
    const window = asRecord(value);
    const windowMinutes = toNonNegInt(window?.window_minutes);
    const resetsAtMs = parseEpochMs(window?.resets_at);
    const usedPercent = window?.used_percent;
    if (!windowMinutes || resetsAtMs === null || typeof usedPercent !== 'number') {
      return [];
    }
    return {
      windowMinutes,
      usedPercent: Math.min(100, Math.max(0, usedPercent)),
      resetsAt: toSafeIsoString(resetsAtMs),
    };
  });
  if (windows.length === 0) {
    return null;
  }
  return {
    plan: sanitizeIdentifierOrPath(limits.plan_type, redactor, 32),
    reportedAt: toSafeIsoString(tsMs),
    windows,
  };
}

/** The thread a user started that led to this one, or the thread itself. */
function rootThread(
  thread: CodexRolloutAccumulator,
  threadsById: ReadonlyMap<string, CodexRolloutAccumulator>,
): CodexRolloutAccumulator {
  const visited = new Set<CodexRolloutAccumulator>();
  let root = thread;
  while (root.parentThreadId && !visited.has(root)) {
    visited.add(root);
    const parent = threadsById.get(root.parentThreadId);
    if (!parent) {
      break;
    }
    root = parent;
  }
  return root;
}

export class CodexSessionIndex {
  private readonly byFile = new Map<string, CodexRolloutAccumulator>();
  private indexCursor: FileReadCursor | undefined;
  private readonly indexTitles = new Map<string, { title: string; updatedAtMs: number }>();

  public clear(): void {
    this.byFile.clear();
    this.indexCursor = undefined;
    this.indexTitles.clear();
  }

  /**
   * Adds every session to `detailsById`, newest first and only once its file is read to the end, so
   * partly counted sessions are never shown. Returns null when this source is not on the machine.
   */
  public *scanSteps(options: {
    codexHomeDir: string | undefined;
    knownServers: ReadonlySet<string>;
    redactor: SecretRedactor;
    nowMs: number;
    detailsById: Map<string, LocalSessionDetail>;
    progress: SessionScanProgress;
  }): Generator<void, SourceUsage | null> {
    const { nowMs, detailsById, progress } = options;

    if (!options.codexHomeDir || !existsSync(options.codexHomeDir)) {
      this.clear();
      return null;
    }

    yield* this.syncSessionIndexTitles(options.codexHomeDir, options.redactor, nowMs);

    const sessionsDir = join(options.codexHomeDir, 'sessions');
    const detected =
      existsSync(sessionsDir) || isSafeRegularFile(join(options.codexHomeDir, 'session_index.jsonl'));

    const candidateFiles: Array<{ filePath: string; mtimeMs: number }> = [];
    if (existsSync(sessionsDir)) {
      yield* collectCodexRolloutFiles(sessionsDir, 0, { visited: 0 }, candidateFiles);
    }

    candidateFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const activeSlice = withFilesOfWeek(candidateFiles, MAX_INDEXED_CODEX_FILES, nowMs);
    progress.filesTotal = activeSlice.length;
    const activeSet = new Set(activeSlice.map((f) => f.filePath));

    for (const cachedPath of Array.from(this.byFile.keys())) {
      if (!activeSet.has(cachedPath)) {
        this.byFile.delete(cachedPath);
      }
    }

    const threadsById = new Map<string, CodexRolloutAccumulator>();
    let limits: LocalPlanLimits | null = null;
    for (const item of activeSlice) {
      yield;
      progress.filesStarted += 1;
      const rawDefaultId = extractThreadIdFromFilename(item.filePath);
      const defaultThreadId =
        sanitizeIdentifierOrPath(rawDefaultId, options.redactor, 128) ?? 'thread';
      const safeFallbackMs = clampEpochMs(item.mtimeMs, nowMs);
      const acc = yield* ingestJsonlFile<CodexRolloutAccumulator>({
        filePath: item.filePath,
        byFile: this.byFile,
        createFresh: () => ({
          threadId: defaultThreadId,
          parentThreadId: null,
          ownHistoryStart: 0,
          filePath: item.filePath,
          cwd: null,
          model: null,
          effort: null,
          originator: null,
          startedAtMs: safeFallbackMs,
          // Filled from events only: copying or renaming a session changes the file time, not its age.
          lastActivityAtMs: 0,
          firstPromptTitle: '',
          totalTaskCount: 0,
          completedTurnsDurationMs: 0,
          usesPerResponseRecords: false,
          lastCumulative: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
          modelUsage: new ModelUsageTally(),
          limits: null,
          seenResponseIds: new Map(),
          tokens: emptyTokenBreakdown(),
          tasks: [],
          openStepByCallId: new Map(),
          syntheticRespSeq: 0,
        }),
        applyLine: (target, line) =>
          this.applyRolloutLine(
            target,
            line,
            options.knownServers,
            options.redactor,
            safeFallbackMs,
          ),
      });
      if (!acc) {
        continue;
      }
      if (acc.limits && acc.limits.reportedAt > (limits?.reportedAt ?? '')) {
        limits = acc.limits;
      }

      const indexMeta = this.indexTitles.get(acc.threadId);
      if (acc.totalTaskCount === 0 && acc.tokens.totalModelTokens === 0 && !indexMeta) {
        continue;
      }

      const detail = this.materializeDetail(acc, indexMeta?.title, options.knownServers, nowMs);
      // Copied transcripts share one session id; keep the copy with the latest activity.
      const existing = detailsById.get(detail.id);
      if (!existing || detail.lastActivityAt > existing.lastActivityAt) {
        detailsById.set(detail.id, detail);
        threadsById.set(acc.threadId, acc);
        // After every file, because results are also published while the scan is running.
        this.countBackgroundThreads(rootThread(acc, threadsById), threadsById, detailsById);
      }
    }

    if (!detected) {
      return null;
    }
    const threads = Array.from(threadsById.values());
    const sessions = new Map<string, SessionUsage & { tallies: ModelUsageTally[] }>();
    for (const thread of threads) {
      const root = rootThread(thread, threadsById);
      if (root.parentThreadId) {
        // The session that started it is not among the files, and it is none by itself.
        continue;
      }
      const id = `codex:${root.threadId}`;
      const session = sessions.get(id) ?? { title: detailsById.get(id)?.title ?? '', tallies: [] };
      session.tallies.push(thread.modelUsage);
      sessions.set(id, session);
    }
    return {
      chats: threads.filter((t) => !t.parentThreadId).map((t) => t.modelUsage),
      subagents: threads.filter((t) => t.parentThreadId).map((t) => t.modelUsage),
      sessions,
      limits,
    };
  }

  /** Codex keeps subagents and automatic reviews in files of their own; adds them to their session. */
  private countBackgroundThreads(
    root: CodexRolloutAccumulator,
    threadsById: ReadonlyMap<string, CodexRolloutAccumulator>,
    detailsById: ReadonlyMap<string, LocalSessionDetail>,
  ): void {
    const subagents: ModelUsageTally[] = [];
    for (const thread of threadsById.values()) {
      const detail = detailsById.get(`codex:${thread.threadId}`);
      if (detail && thread !== root && rootThread(thread, threadsById) === root) {
        detail.parentSessionId = `codex:${root.threadId}`;
        subagents.push(thread.modelUsage);
      }
    }
    const detail = detailsById.get(`codex:${root.threadId}`);
    if (detail && subagents.length > 0) {
      detail.tokens = sumTokens(root.tokens, subagents);
      detail.modelUsage = summarizeModelUsage(root.modelUsage, subagents);
    }
  }

  private *syncSessionIndexTitles(
    codexHomeDir: string,
    redactor: SecretRedactor,
    nowMs: number,
  ): Generator<void, void> {
    const indexFile = join(codexHomeDir, 'session_index.jsonl');
    if (!isSafeRegularFile(indexFile)) {
      this.indexCursor = undefined;
      this.indexTitles.clear();
      return;
    }

    let hasMore = true;
    while (hasMore) {
      let pass;
      try {
        pass = readIncrementalJsonlLines(indexFile, this.indexCursor, {
          maxPassBytes: INGEST_PASS_BYTES,
        });
      } catch {
        // Ignore unreadable session_index.jsonl.
        return;
      }
      if (pass.reset) {
        this.indexTitles.clear();
      }
      this.indexCursor = pass.cursor;
      hasMore = pass.hasMore;

      for (const line of pass.lines) {
        try {
          const obj = JSON.parse(line) as Record<string, unknown>;
          const id = sanitizeIdentifierOrPath(obj.id, redactor, 128);
          const rawTitle =
            typeof obj.thread_name === 'string'
              ? obj.thread_name
              : typeof obj.title === 'string'
                ? obj.title
                : '';
          if (!id) {
            continue;
          }
          const cleanTitle = sanitizeSessionTitle(rawTitle, redactor);
          const updatedAtMs = clampEpochMs(obj.updated_at, nowMs);
          if (cleanTitle) {
            this.indexTitles.set(id, { title: cleanTitle, updatedAtMs });
          }
        } catch {
          // Ignore malformed index line.
        }
      }
      yield;
    }
  }

  private applyRolloutLine(
    acc: CodexRolloutAccumulator,
    line: string,
    knownServers: ReadonlySet<string>,
    redactor: SecretRedactor,
    fallbackMs: number,
  ): void {
    let obj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return;
      }
      obj = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const ownTsMs = parseEpochMs(obj.timestamp);
    const tsMs = ownTsMs ?? (acc.lastActivityAtMs || fallbackMs);
    if (acc.totalTaskCount === 0 && acc.tokens.totalModelTokens === 0 && tsMs < acc.startedAtMs) {
      acc.startedAtMs = tsMs;
    }
    if (ownTsMs !== null && ownTsMs > acc.lastActivityAtMs) {
      acc.lastActivityAtMs = ownTsMs;
    }

    const topType = typeof obj.type === 'string' ? obj.type : '';
    const payload =
      obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)
        ? (obj.payload as Record<string, unknown>)
        : undefined;

    if (topType === 'session_meta' && payload) {
      const safeId = sanitizeIdentifierOrPath(payload.id, redactor, 128);
      if (safeId) {
        acc.threadId = safeId;
      }
      acc.parentThreadId = sanitizeIdentifierOrPath(payload.parent_thread_id, redactor, 128);
      acc.ownHistoryStart = toNonNegInt(payload.subagent_history_start_ordinal);
      if (!acc.cwd) {
        acc.cwd = sanitizeIdentifierOrPath(payload.cwd, redactor, 2_048);
      }
      const safeOriginator = sanitizeIdentifierOrPath(payload.originator, redactor, 128);
      if (safeOriginator) {
        acc.originator = safeOriginator;
      }
      const metaTs = clampEpochMs(payload.timestamp, tsMs);
      acc.startedAtMs = Math.min(acc.startedAtMs, metaTs);
      return;
    }

    if (topType === 'turn_context' && payload) {
      const safeCwd = sanitizeIdentifierOrPath(payload.cwd, redactor, 2_048);
      if (safeCwd) {
        acc.cwd = safeCwd;
      }
      const safeModel = sanitizeIdentifierOrPath(payload.model, redactor, 128);
      if (safeModel) {
        acc.model = safeModel;
      }
      acc.effort = parseEffort(payload.effort);
      return;
    }

    if (
      topType === 'token_usage_record' ||
      (topType === 'event_msg' && payload?.type === 'token_usage_record')
    ) {
      const rec = payload ?? obj;
      this.applyPerResponseUsageRecord(acc, rec, redactor, tsMs);
      return;
    }

    if (topType === 'event_msg' && payload) {
      const evtType = typeof payload.type === 'string' ? payload.type : '';

      if (evtType === 'task_started' || evtType === 'turn_started') {
        const lastTask = acc.tasks[acc.tasks.length - 1];
        if (!lastTask || lastTask.status !== 'working') {
          this.openNewTask(acc, '', false, tsMs);
        }
        return;
      }

      if (evtType === 'user_message' && typeof payload.message === 'string') {
        if (!isBoilerplateContextMessage(payload.message)) {
          const clean = sanitizeSessionTitle(payload.message, redactor);
          if (clean) {
            this.assignOrOpenUserTask(acc, clean, tsMs);
          }
        }
        return;
      }

      if (
        evtType === 'task_complete' ||
        evtType === 'turn_complete' ||
        evtType === 'turn_aborted'
      ) {
        const current = acc.tasks[acc.tasks.length - 1];
        if (current && current.status === 'working') {
          const dur =
            typeof payload.duration_ms === 'number' && Number.isFinite(payload.duration_ms)
              ? Math.max(0, Math.round(payload.duration_ms))
              : Math.max(0, tsMs - current.startedAtMs);
          current.status = evtType === 'turn_aborted' ? 'aborted' : 'completed';
          current.endedAtMs = Math.max(current.startedAtMs, tsMs);
          current.explicitDurationMs = dur;
          acc.completedTurnsDurationMs += dur;
        }
        return;
      }

      const isCopied = typeof obj.ordinal === 'number' && obj.ordinal < acc.ownHistoryStart;
      if (evtType === 'token_count' && !isCopied) {
        acc.limits = readPlanLimits(payload.rate_limits, tsMs, redactor) ?? acc.limits;
      }

      if (evtType === 'token_count' && !acc.usesPerResponseRecords) {
        const info =
          payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
            ? (payload.info as Record<string, unknown>)
            : undefined;
        const totalUsage =
          info?.total_token_usage &&
          typeof info.total_token_usage === 'object' &&
          !Array.isArray(info.total_token_usage)
            ? (info.total_token_usage as Record<string, unknown>)
            : typeof info?.input_tokens === 'number'
              ? info
              : undefined;

        if (totalUsage) {
          const cumInput = toNonNegInt(totalUsage.input_tokens);
          const cumCached = Math.min(cumInput, toNonNegInt(totalUsage.cached_input_tokens));
          const cumOutput = toNonNegInt(totalUsage.output_tokens);

          const counterReset =
            cumInput < acc.lastCumulative.inputTokens ||
            cumOutput < acc.lastCumulative.outputTokens;
          const baseInput = counterReset ? 0 : acc.lastCumulative.inputTokens;
          const baseCached = counterReset ? 0 : acc.lastCumulative.cachedInputTokens;
          const baseOutput = counterReset ? 0 : acc.lastCumulative.outputTokens;

          const deltaInput = Math.max(0, cumInput - baseInput);
          const deltaCached = Math.min(deltaInput, Math.max(0, cumCached - baseCached));
          const deltaOutput = Math.max(0, cumOutput - baseOutput);

          acc.lastCumulative = {
            inputTokens: cumInput,
            cachedInputTokens: cumCached,
            outputTokens: cumOutput,
          };

          const delta: LocalSessionTokenBreakdown = {
            newInputTokens: Math.max(0, deltaInput - deltaCached),
            cacheReadTokens: deltaCached,
            cacheWriteTokens: 0,
            outputTokens: deltaOutput,
            totalModelTokens: 0,
          };
          delta.totalModelTokens =
            delta.newInputTokens + delta.cacheReadTokens + delta.outputTokens;

          // A copied total is only where the counter of this thread starts.
          if (delta.totalModelTokens > 0 && !isCopied) {
            addTokensMutable(acc.tokens, delta, 1);
            // Codex reports the running total after every response, so each growth is one call.
            acc.modelUsage.add({
              model: acc.model,
              effort: acc.effort,
              atMs: tsMs,
              tokens: delta,
            });
            let current = acc.tasks[acc.tasks.length - 1];
            if (!current) {
              this.openNewTask(acc, 'Codex run', false, tsMs);
              current = acc.tasks[acc.tasks.length - 1]!;
            }
            current.lastEventAtMs = Math.max(current.lastEventAtMs, tsMs);
            addTokensMutable(current.tokens, delta, 1);
          }
        }
        return;
      }

      if (evtType === 'agent_message') {
        const current = acc.tasks[acc.tasks.length - 1];
        if (current) {
          current.hasAssistantReply = true;
          current.lastEventAtMs = Math.max(current.lastEventAtMs, tsMs);
        }
      }
      return;
    }

    if (topType === 'response_item' && payload) {
      const itemType = typeof payload.type === 'string' ? payload.type : '';

      if (itemType === 'message' && payload.role === 'user' && Array.isArray(payload.content)) {
        const texts: string[] = [];
        for (const c of payload.content) {
          if (!c || typeof c !== 'object') {
            continue;
          }
          const block = c as Record<string, unknown>;
          const rawText = typeof block.text === 'string' ? block.text : '';
          if (rawText && !isBoilerplateContextMessage(rawText)) {
            texts.push(rawText);
          }
        }
        if (texts.length > 0) {
          const clean = sanitizeSessionTitle(texts.join('\n'), redactor);
          if (clean) {
            this.assignOrOpenUserTask(acc, clean, tsMs);
          }
        }
        return;
      }

      if (itemType === 'message' && payload.role === 'assistant') {
        const current = acc.tasks[acc.tasks.length - 1];
        if (current) {
          current.hasAssistantReply = true;
          current.lastEventAtMs = Math.max(current.lastEventAtMs, tsMs);
        }
        return;
      }

      if (
        itemType === 'function_call' ||
        itemType === 'custom_tool_call' ||
        itemType === 'mcp_tool_call'
      ) {
        let current = acc.tasks[acc.tasks.length - 1];
        if (!current) {
          this.openNewTask(acc, 'Codex run', false, tsMs);
          current = acc.tasks[acc.tasks.length - 1]!;
        }
        current.lastEventAtMs = Math.max(current.lastEventAtMs, tsMs);
        current.hasAssistantReply = false;

        const callId =
          sanitizeIdentifierOrPath(payload.call_id, redactor, 128) ??
          sanitizeIdentifierOrPath(payload.id, redactor, 128) ??
          `call-${current.taskNumber}-${current.steps.length + 1}`;

        if (acc.openStepByCallId.has(callId)) {
          return;
        }

        let kind: 'mcp' | 'builtin' = 'builtin';
        let serverName: string | null = null;
        let toolName = 'tool';
        let rawName = 'tool';

        if (
          itemType === 'mcp_tool_call' &&
          typeof payload.server === 'string' &&
          typeof payload.tool === 'string'
        ) {
          kind = 'mcp';
          serverName = sanitizeIdentifierOrPath(payload.server, redactor, 256) ?? 'server';
          toolName = sanitizeIdentifierOrPath(payload.tool, redactor, 256) ?? 'tool';
          rawName = `mcp__${serverName}__${toolName}`;
        } else if (typeof payload.name === 'string' && payload.name.trim()) {
          rawName = sanitizeIdentifierOrPath(payload.name, redactor, 512) ?? 'tool';
          const parsedMcp = parseMcpToolIdentifier(rawName, knownServers);
          if (parsedMcp) {
            kind = 'mcp';
            serverName = parsedMcp.serverName;
            toolName = parsedMcp.toolName;
          } else {
            toolName = rawName;
          }
        }

        const rawArgs = payload.arguments ?? payload.input;
        if (current.steps.length < MAX_RETAINED_STEPS) {
          const stepIdx =
            current.steps.push({
              stepId: callId,
              callId,
              kind,
              rawToolName: rawName,
              toolName,
              serverName,
              summary: extractRedactedStepSummary(rawArgs, redactor),
              startedAtMs: tsMs,
              endedAtMs: null,
              durationMs: null,
              inputTokens: estimateToolPayloadTokens(rawArgs),
              outputTokens: 0,
              isError: false,
            }) - 1;
          acc.openStepByCallId.set(callId, { taskNumber: current.taskNumber, stepIdx });
        }
        return;
      }

      if (
        itemType === 'function_call_output' ||
        itemType === 'custom_tool_call_output' ||
        itemType === 'mcp_tool_call_output'
      ) {
        const callId = sanitizeIdentifierOrPath(payload.call_id, redactor, 128);
        if (callId) {
          const ref = acc.openStepByCallId.get(callId);
          if (ref) {
            acc.openStepByCallId.delete(callId);
            const task = acc.tasks.find((t) => t.taskNumber === ref.taskNumber);
            const step = task?.steps[ref.stepIdx];
            if (step) {
              step.endedAtMs = Math.max(step.startedAtMs, tsMs);
              step.durationMs = Math.max(0, step.endedAtMs - step.startedAtMs);
              step.outputTokens += estimateToolPayloadTokens(payload.output ?? payload.result);
              step.isError = payload.is_error === true;
            }
          }
        }
        const current = acc.tasks[acc.tasks.length - 1];
        if (current) {
          current.lastEventAtMs = Math.max(current.lastEventAtMs, tsMs);
        }
      }
    }
  }

  private applyPerResponseUsageRecord(
    acc: CodexRolloutAccumulator,
    rec: Record<string, unknown>,
    redactor: SecretRedactor,
    tsMs: number,
  ): void {
    const usageSource =
      rec.usage && typeof rec.usage === 'object' && !Array.isArray(rec.usage)
        ? (rec.usage as Record<string, unknown>)
        : rec;

    const input = toNonNegInt(usageSource.input_tokens);
    const cached = Math.min(input, toNonNegInt(usageSource.cached_input_tokens));
    const output = toNonNegInt(usageSource.output_tokens);

    const nextTokens: LocalSessionTokenBreakdown = {
      newInputTokens: Math.max(0, input - cached),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      outputTokens: output,
      totalModelTokens: 0,
    };
    nextTokens.totalModelTokens =
      nextTokens.newInputTokens + nextTokens.cacheReadTokens + nextTokens.outputTokens;

    if (nextTokens.totalModelTokens === 0) {
      return;
    }

    if (!acc.usesPerResponseRecords) {
      acc.usesPerResponseRecords = true;
      // A thread that a newer Codex continued has records only from then on. What the running total
      // counted before stays, unless it may already include this response.
      const threadUsage = asRecord(rec.thread_token_usage);
      const threadTokens =
        toNonNegInt(threadUsage?.input_tokens) + toNonNegInt(threadUsage?.output_tokens);
      const countedTokens = acc.lastCumulative.inputTokens + acc.lastCumulative.outputTokens;
      if (threadTokens - input - output < countedTokens) {
        acc.tokens = emptyTokenBreakdown();
        acc.modelUsage.clear();
        for (const task of acc.tasks) {
          task.tokens = emptyTokenBreakdown();
        }
      }
    }

    let current = acc.tasks[acc.tasks.length - 1];
    if (!current) {
      this.openNewTask(acc, 'Codex run', false, tsMs);
      current = acc.tasks[acc.tasks.length - 1]!;
    }
    current.lastEventAtMs = Math.max(current.lastEventAtMs, tsMs);

    const respId =
      typeof rec.response_id === 'string' && rec.response_id.trim()
        ? rec.response_id.trim()
        : `resp-${(acc.syntheticRespSeq += 1)}`;

    const prev = acc.seenResponseIds.get(respId);
    if (prev) {
      acc.modelUsage.add(prev.call, -1);
      addTokensMutable(acc.tokens, prev.call.tokens, -1);
      const ownerTask = acc.tasks.find((t) => t.taskNumber === prev.taskNumber);
      if (ownerTask) {
        addTokensMutable(ownerTask.tokens, prev.call.tokens, -1);
      }
    } else if (acc.seenResponseIds.size >= MAX_SEEN_RESPONSE_IDS) {
      const oldestKey = acc.seenResponseIds.keys().next().value;
      if (oldestKey !== undefined) {
        acc.seenResponseIds.delete(oldestKey);
      }
    }

    const targetTaskNum = prev?.taskNumber ?? current.taskNumber;
    const call: ModelCall = {
      model: sanitizeIdentifierOrPath(rec.model, redactor, 128) ?? (prev?.call ?? acc).model,
      effort: (prev?.call ?? acc).effort,
      atMs: prev?.call.atMs ?? tsMs,
      tokens: nextTokens,
    };
    acc.seenResponseIds.set(respId, { taskNumber: targetTaskNum, call });
    acc.modelUsage.add(call);
    addTokensMutable(acc.tokens, nextTokens, 1);
    // The task is gone once a long session drops its oldest ones; its tokens go to no other task.
    const owner = acc.tasks.find((t) => t.taskNumber === targetTaskNum);
    if (owner) {
      addTokensMutable(owner.tokens, nextTokens, 1);
    }
  }

  private assignOrOpenUserTask(acc: CodexRolloutAccumulator, title: string, tsMs: number): void {
    if (!acc.firstPromptTitle) {
      acc.firstPromptTitle = title;
    }

    const current = acc.tasks[acc.tasks.length - 1];
    if (
      current &&
      current.status === 'working' &&
      !current.hasExplicitUserTitle &&
      current.steps.length === 0
    ) {
      current.title = title;
      current.hasExplicitUserTitle = true;
      current.lastEventAtMs = Math.max(current.lastEventAtMs, tsMs);
      return;
    }

    if (current && current.status === 'working') {
      if (current.title === title && Math.abs(tsMs - current.startedAtMs) < 5_000) {
        return;
      }
      const endMs = Math.max(current.startedAtMs, Math.min(current.lastEventAtMs, tsMs));
      const dur = Math.max(0, endMs - current.startedAtMs);
      current.status = 'completed';
      current.endedAtMs = endMs;
      current.explicitDurationMs = dur;
      acc.completedTurnsDurationMs += dur;
    }

    this.openNewTask(acc, title, true, tsMs);
  }

  private openNewTask(
    acc: CodexRolloutAccumulator,
    title: string,
    hasExplicitUserTitle: boolean,
    tsMs: number,
  ): void {
    acc.totalTaskCount += 1;
    if (acc.totalTaskCount === 1) {
      acc.startedAtMs = Math.min(acc.startedAtMs, tsMs);
    }
    const taskNumber = acc.totalTaskCount;
    acc.tasks.push({
      taskId: `task-${taskNumber}`,
      taskNumber,
      title: title || `Task #${taskNumber}`,
      hasExplicitUserTitle,
      status: 'working',
      startedAtMs: tsMs,
      lastEventAtMs: tsMs,
      endedAtMs: null,
      explicitDurationMs: null,
      hasAssistantReply: false,
      tokens: emptyTokenBreakdown(),
      steps: [],
    });

    if (acc.tasks.length > MAX_RETAINED_TASKS) {
      acc.tasks.shift();
    }
  }

  private materializeDetail(
    acc: CodexRolloutAccumulator,
    indexTitle: string | undefined,
    knownServers: ReadonlySet<string>,
    nowMs: number,
  ): LocalSessionDetail {
    const lastActivityAtMs = acc.lastActivityAtMs || acc.startedAtMs;
    const title = indexTitle || acc.firstPromptTitle || 'Untitled Codex session';
    const origLower = (acc.originator ?? '').toLowerCase();
    const providerLabel =
      origLower.includes('desktop') || origLower.includes('app')
        ? 'OpenAI Codex · App'
        : 'OpenAI Codex';

    let sessionIsWorking = false;
    let openTurnDurationMs = 0;
    let currentTaskStartedAt: string | null = null;

    const materializedTasks: LocalSessionTask[] = acc.tasks.map((t, idx) => {
      const isLatest = idx === acc.tasks.length - 1;
      const isActuallyWorking =
        isLatest &&
        t.status === 'working' &&
        nowMs - lastActivityAtMs < OPEN_TURN_STALE_IDLE_MS;

      let status = t.status;
      let durationMs: number;
      let endedAt: string | null =
        t.endedAtMs !== null ? toSafeIsoString(t.endedAtMs) : null;

      if (isActuallyWorking) {
        sessionIsWorking = true;
        status = 'working';
        durationMs = Math.max(0, nowMs - t.startedAtMs);
        openTurnDurationMs += durationMs;
        currentTaskStartedAt = toSafeIsoString(t.startedAtMs);
      } else if (t.status === 'working') {
        status = 'completed';
        durationMs = Math.max(0, t.lastEventAtMs - t.startedAtMs);
        endedAt = toSafeIsoString(Math.max(t.startedAtMs, t.lastEventAtMs));
        openTurnDurationMs += durationMs;
      } else {
        durationMs =
          t.explicitDurationMs ??
          Math.max(0, (t.endedAtMs ?? t.lastEventAtMs) - t.startedAtMs);
      }

      const steps: LocalTaskStep[] = t.steps.map((s) => {
        const reParsed = s.kind === 'mcp' ? parseMcpToolIdentifier(s.rawToolName, knownServers) : null;
        return {
          stepId: s.stepId,
          kind: s.kind,
          toolName: reParsed ? reParsed.toolName : s.toolName,
          serverName: reParsed ? reParsed.serverName : s.serverName,
          summary: s.summary,
          startedAt: toSafeIsoString(s.startedAtMs),
          endedAt: s.endedAtMs !== null ? toSafeIsoString(s.endedAtMs) : null,
          durationMs: s.durationMs,
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          stepTokens: s.inputTokens + s.outputTokens,
          isError: s.isError,
          firewallCall: null,
        };
      });

      return {
        taskId: t.taskId,
        taskNumber: t.taskNumber,
        title: t.title,
        status,
        startedAt: toSafeIsoString(t.startedAtMs),
        endedAt,
        durationMs,
        tokens: { ...t.tokens },
        mcpCallCount: steps.filter((s) => s.kind === 'mcp').length,
        mcpTokens: 0,
        blockedCount: 0,
        redactionCount: 0,
        steps,
      };
    });

    materializedTasks.reverse();

    return {
      id: `codex:${acc.threadId}`,
      provider: 'codex',
      providerLabel,
      title,
      projectName: deriveProjectName(acc.cwd, 'Codex'),
      cwd: acc.cwd,
      accountId: null,
      isActiveAccount: true,
      model: acc.model,
      status: sessionIsWorking ? 'working' : 'idle',
      isArchived: false,
      startedAt: toSafeIsoString(acc.startedAtMs),
      lastActivityAt: toSafeIsoString(lastActivityAtMs),
      workingDurationMs: acc.completedTurnsDurationMs + openTurnDurationMs,
      currentTaskStartedAt,
      taskCount: acc.totalTaskCount,
      tokens: { ...acc.tokens },
      tokensAvailable: true,
      mcpCallCount: materializedTasks.reduce((sum, t) => sum + t.mcpCallCount, 0),
      measuredMcpCallCount: 0,
      mcpTokens: 0,
      blockedCount: 0,
      redactionCount: 0,
      tasks: materializedTasks,
      modelUsage: summarizeModelUsage(acc.modelUsage, []),
    };
  }
}
