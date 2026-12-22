import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { SecretRedactor } from '../../engines/secret-redactor.js';
import type {
  LocalSessionDetail,
  LocalSessionProvider,
  LocalSessionTask,
  LocalSessionTokenBreakdown,
  LocalTaskStep,
} from '../../shared/ipc-protocol.js';
import type { ClaudeDesktopSessionMeta } from './claude-desktop-meta.js';
import {
  type FileReadCursor,
  ingestJsonlFile,
  isRealDirectory,
  mtimeMsOrZero,
} from './incremental-jsonl.js';
import {
  addTokensMutable,
  asRecord,
  emptyTokenBreakdown,
  type ModelCall,
  ModelUsageTally,
  parseEffort,
  type SubagentTranscript,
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
import {
  type SessionUsage,
  type SourceUsage,
  weekStartMs,
  withFilesOfWeek,
} from './usage-week.js';

const MAX_INDEXED_TRANSCRIPT_FILES = 120;
const MAX_SCANNED_DIR_ENTRIES = 2_500;
const FAST_BULK_TOOL_RESULT_THRESHOLD = 131_072;
const MAX_RETAINED_TASKS_PER_SESSION = 160;
const MAX_RETAINED_STEPS_PER_TASK = 120;
/** More than one session can call in a week, because the weekly totals are made from these. */
const MAX_SEEN_MESSAGE_IDS = 20_000;
const MAX_SUBAGENT_FILES_PER_SESSION = 256;
const TALLY_CALLS_PER_STEP = 1_000;
const OPEN_TURN_STALE_IDLE_MS = 90_000;
const OPEN_STEP_WORKING_WINDOW_MS = 300_000;
const MAX_ACTIVE_EVENT_GAP_MS = 5 * 60_000;
const MAX_REASONABLE_TURN_DURATION_MS = 4 * 3_600_000;

const BULK_TIMESTAMP_RE = /"timestamp"\s*:\s*"([^"]{10,40})"/;
const BULK_TOOL_RESULT_ID_RE = /"tool_use_id"\s*:\s*"([^"]{1,128})"/g;

interface MutableStep {
  stepId: string;
  toolUseId: string;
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

interface MutableTask {
  taskId: string;
  taskNumber: number;
  title: string;
  status: 'working' | 'completed' | 'aborted';
  startedAtMs: number;
  lastEventAtMs: number;
  activeIntervalMs: number;
  endedAtMs: number | null;
  explicitDurationMs: number | null;
  hasAssistantTextReply: boolean;
  tokens: LocalSessionTokenBreakdown;
  steps: MutableStep[];
}

interface ClaudeTranscriptAccumulator {
  sessionId: string;
  filePath: string;
  cursor?: FileReadCursor;
  cwd: string | null;
  model: string | null;
  startedAtMs: number;
  lastActivityAtMs: number;
  customTitle: string;
  aiTitle: string;
  summaryTitle: string;
  firstPromptTitle: string;
  totalTaskCount: number;
  completedTurnsDurationMs: number;
  lastContextWindowTokens: number;
  tokens: LocalSessionTokenBreakdown;
  tasks: MutableTask[];
  modelUsage: ModelUsageTally;
  seenMessages: Map<string, { taskNumber: number; call: ModelCall }>;
  /** Subagent calls that older Claude Code versions wrote into the main transcript, by message id. */
  sidechainCalls: Map<string, ModelCall>;
  openStepByToolUseId: Map<string, { taskNumber: number; stepIdx: number }>;
  syntheticMsgSeq: number;
}

function recordTaskEventTimestamp(task: MutableTask, tsMs: number): void {
  if (tsMs > task.lastEventAtMs) {
    const gap = tsMs - task.lastEventAtMs;
    if (gap <= MAX_ACTIVE_EVENT_GAP_MS) {
      task.activeIntervalMs += gap;
    }
    task.lastEventAtMs = tsMs;
  }
}

function createFreshAccumulator(
  sessionId: string,
  filePath: string,
  fallbackMs: number,
): ClaudeTranscriptAccumulator {
  return {
    sessionId,
    filePath,
    cwd: null,
    model: null,
    startedAtMs: fallbackMs,
    // Filled from events only: copying or renaming a session changes the file time, not its age.
    lastActivityAtMs: 0,
    customTitle: '',
    aiTitle: '',
    summaryTitle: '',
    firstPromptTitle: '',
    totalTaskCount: 0,
    completedTurnsDurationMs: 0,
    lastContextWindowTokens: 0,
    tokens: emptyTokenBreakdown(),
    tasks: [],
    modelUsage: new ModelUsageTally(),
    seenMessages: new Map(),
    sidechainCalls: new Map(),
    openStepByToolUseId: new Map(),
    syntheticMsgSeq: 0,
  };
}

/** The model call an assistant entry belongs to, or null when no model was asked. */
function readModelCall(entry: Record<string, unknown>, redactor: SecretRedactor): ModelCall | null {
  const msg = asRecord(entry.message);
  const usage = asRecord(msg?.usage);
  if (!msg || !usage || entry.isApiErrorMessage === true) {
    return null;
  }
  if (typeof msg.model === 'string' && msg.model.startsWith('<synthetic')) {
    return null;
  }
  const tokens = emptyTokenBreakdown();
  addTokensMutable(tokens, {
    newInputTokens: toNonNegInt(usage.input_tokens),
    cacheReadTokens: toNonNegInt(usage.cache_read_input_tokens),
    cacheWriteTokens: toNonNegInt(usage.cache_creation_input_tokens),
    outputTokens: toNonNegInt(usage.output_tokens),
    totalModelTokens: 0,
  });
  if (tokens.totalModelTokens === 0) {
    return null;
  }
  return {
    model: sanitizeIdentifierOrPath(msg.model, redactor, 128),
    effort: parseEffort(entry.effort),
    atMs: parseEpochMs(entry.timestamp) ?? 0,
    tokens,
    hourCacheWriteTokens: toNonNegInt(asRecord(usage.cache_creation)?.ephemeral_1h_input_tokens),
    isFast: usage.speed === 'fast',
  };
}

function messageId(entry: Record<string, unknown>): string | null {
  const id = asRecord(entry.message)?.id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/** Newer Claude Code versions keep each subagent in `<session id>/subagents/*.jsonl`. */
function listSubagentFiles(transcriptPath: string): string[] {
  const sessionId = basename(transcriptPath, '.jsonl');
  if (sessionId === '.' || sessionId === '..') {
    return [];
  }
  const sessionDir = join(dirname(transcriptPath), sessionId);
  const subagentsDir = join(sessionDir, 'subagents');
  if (!isRealDirectory(sessionDir) || !isRealDirectory(subagentsDir)) {
    return [];
  }
  try {
    return readdirSync(subagentsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => join(subagentsDir, entry.name))
      .sort()
      .slice(0, MAX_SUBAGENT_FILES_PER_SESSION);
  } catch {
    return [];
  }
}

function applySubagentLine(
  acc: SubagentTranscript,
  line: string,
  filePath: string,
  redactor: SecretRedactor,
): void {
  // Tool results are most of these files, and only model calls are counted here.
  if (!line.includes('"usage"') || !line.includes('"assistant"')) {
    return;
  }
  const entry = asRecord(JSON.parse(line));
  if (entry?.type !== 'assistant') {
    return;
  }
  const call = readModelCall(entry, redactor);
  if (call) {
    acc.calls.set(messageId(entry) ?? `${filePath}#${acc.calls.size}`, call);
  }
}

/** Adds a call made since `sinceMs`, unless a longer version of it is there already. */
function keepLongestCall(
  calls: Map<string, ModelCall>,
  id: string,
  call: ModelCall,
  sinceMs: number,
): void {
  const known = calls.get(id);
  if (
    call.atMs >= sinceMs &&
    !(known && known.tokens.totalModelTokens >= call.tokens.totalModelTokens)
  ) {
    calls.set(id, call);
  }
}

function* tallySteps(calls: Iterable<ModelCall>): Generator<void, ModelUsageTally> {
  const tally = new ModelUsageTally();
  let count = 0;
  for (const call of calls) {
    tally.add(call);
    count += 1;
    if (count % TALLY_CALLS_PER_STEP === 0) {
      yield;
    }
  }
  return tally;
}

export class ClaudeSessionIndex {
  private readonly byFile = new Map<string, ClaudeTranscriptAccumulator>();
  private readonly subagentsByFile = new Map<string, SubagentTranscript>();

  public clear(): void {
    this.byFile.clear();
    this.subagentsByFile.clear();
  }

  /**
   * Adds every session to `detailsById`, newest first and only once its file is read to the end, so
   * partly counted sessions are never shown. Returns null when this source is not on the machine.
   */
  public *scanSteps(options: {
    claudeProjectsDir: string | undefined;
    desktopByCliSessionId: Map<string, ClaudeDesktopSessionMeta>;
    desktopAllSessions: readonly ClaudeDesktopSessionMeta[];
    deletedSessionIds: ReadonlySet<string>;
    knownServers: ReadonlySet<string>;
    redactor: SecretRedactor;
    nowMs: number;
    detailsById: Map<string, LocalSessionDetail>;
    progress: SessionScanProgress;
  }): Generator<void, SourceUsage | null> {
    const { nowMs, detailsById, progress } = options;
    let detected = false;

    const candidateFiles: Array<{ filePath: string; mtimeMs: number; isDesktopLinked: boolean }> =
      [];

    if (options.claudeProjectsDir && existsSync(options.claudeProjectsDir)) {
      detected = true;
      // Fails the scan when it cannot be read, which keeps what this source had before.
      const projectDirs = readdirSync(options.claudeProjectsDir, { withFileTypes: true }).filter(
        (d) => d.isDirectory() && !d.isSymbolicLink(),
      );

      // Recently used projects first, so the scan budget never runs out before the active ones.
      const projectPaths: Array<{ path: string; mtimeMs: number }> = [];
      for (const dir of projectDirs) {
        const path = join(options.claudeProjectsDir, dir.name);
        projectPaths.push({ path, mtimeMs: mtimeMsOrZero(path) });
        yield;
      }
      projectPaths.sort((a, b) => b.mtimeMs - a.mtimeMs);

      let visited = 0;
      for (const { path: projFullPath } of projectPaths) {
        if (visited >= MAX_SCANNED_DIR_ENTRIES) {
          break;
        }
        let entries;
        try {
          entries = readdirSync(projFullPath, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const item of entries) {
          visited += 1;
          if (visited > MAX_SCANNED_DIR_ENTRIES) {
            break;
          }
          if (!item.isFile() || item.isSymbolicLink() || !item.name.endsWith('.jsonl')) {
            continue;
          }
          const fullFile = join(projFullPath, item.name);
          try {
            const lst = lstatSync(fullFile);
            if (!lst.isSymbolicLink() && lst.isFile() && lst.size > 0) {
              const stem = basename(item.name, '.jsonl');
              candidateFiles.push({
                filePath: fullFile,
                mtimeMs: lst.mtimeMs,
                isDesktopLinked: options.desktopByCliSessionId.has(stem),
              });
            }
          } catch {
            // Skip unreadable or vanished file.
          }
          yield;
        }
      }
    }

    candidateFiles.sort((a, b) => {
      if (a.isDesktopLinked !== b.isDesktopLinked) {
        return a.isDesktopLinked ? -1 : 1;
      }
      return b.mtimeMs - a.mtimeMs;
    });
    const activeSlice = withFilesOfWeek(
      candidateFiles,
      MAX_INDEXED_TRANSCRIPT_FILES,
      nowMs,
    ).sort((a, b) => b.mtimeMs - a.mtimeMs);
    progress.filesTotal = activeSlice.length;
    const activePaths = new Set(activeSlice.map((f) => f.filePath));

    for (const cachedPath of Array.from(this.byFile.keys())) {
      if (!activePaths.has(cachedPath)) {
        this.byFile.delete(cachedPath);
      }
    }

    const matchedCliSessionIds = new Set<string>();
    const transcriptActivityMs = new Map<string, number>();
    const activeSubagentPaths = new Set<string>();
    const countedTranscripts: ClaudeTranscriptAccumulator[] = [];
    const sessions = new Map<string, SessionUsage>();

    for (const item of activeSlice) {
      yield;
      progress.filesStarted += 1;
      const rawDefaultId = basename(item.filePath, '.jsonl');
      const defaultSessionId =
        sanitizeIdentifierOrPath(rawDefaultId, options.redactor, 128) ?? 'session';
      if (
        options.deletedSessionIds.has(rawDefaultId) ||
        options.deletedSessionIds.has(defaultSessionId)
      ) {
        this.byFile.delete(item.filePath);
        continue;
      }

      const safeFallbackMs = clampEpochMs(item.mtimeMs, nowMs);
      const acc = yield* ingestJsonlFile<ClaudeTranscriptAccumulator>({
        filePath: item.filePath,
        byFile: this.byFile,
        createFresh: () => createFreshAccumulator(defaultSessionId, item.filePath, safeFallbackMs),
        applyLine: (target, line) =>
          this.applyTranscriptLine(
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

      if (options.deletedSessionIds.has(acc.sessionId)) {
        continue;
      }
      countedTranscripts.push(acc);

      const desktopMeta =
        options.desktopByCliSessionId.get(acc.sessionId) ??
        options.desktopByCliSessionId.get(defaultSessionId);

      if (desktopMeta) {
        matchedCliSessionIds.add(acc.sessionId);
        matchedCliSessionIds.add(defaultSessionId);
        if (desktopMeta.cliSessionId) {
          matchedCliSessionIds.add(desktopMeta.cliSessionId);
        }
      }

      if (acc.totalTaskCount === 0 && acc.tokens.totalModelTokens === 0 && !desktopMeta) {
        continue;
      }

      const subagentCalls = new Map<string, ModelCall>();
      const addSubagentCalls = (calls: ReadonlyMap<string, ModelCall>) => {
        for (const [id, call] of calls) {
          if (!acc.seenMessages.has(id)) {
            keepLongestCall(subagentCalls, id, call, 0);
          }
        }
      };
      addSubagentCalls(acc.sidechainCalls);
      for (const filePath of listSubagentFiles(item.filePath)) {
        yield;
        activeSubagentPaths.add(filePath);
        const subagent = yield* ingestJsonlFile<SubagentTranscript>({
          filePath,
          byFile: this.subagentsByFile,
          createFresh: () => ({ calls: new Map() }),
          applyLine: (target, line) =>
            applySubagentLine(target, line, filePath, options.redactor),
        });
        if (subagent) {
          addSubagentCalls(subagent.calls);
        }
      }
      const subagentUsage = ModelUsageTally.of(subagentCalls.values());

      const detail = this.materializeDetail(
        acc,
        subagentUsage,
        desktopMeta,
        options.knownServers,
        nowMs,
      );
      // Copied transcripts share one session id; keep the copy with the latest activity. Not by
      // `lastActivityAt`, which the desktop app's own record can make equal for both.
      const activityMs = acc.lastActivityAtMs || acc.startedAtMs;
      if (activityMs > (transcriptActivityMs.get(detail.id) ?? Number.NEGATIVE_INFINITY)) {
        transcriptActivityMs.set(detail.id, activityMs);
        detailsById.set(detail.id, detail);
        sessions.set(detail.id, {
          title: detail.title,
          tallies: [acc.modelUsage, subagentUsage],
        });
      }
    }

    for (const cachedPath of Array.from(this.subagentsByFile.keys())) {
      if (!activeSubagentPaths.has(cachedPath)) {
        this.subagentsByFile.delete(cachedPath);
      }
    }

    for (const meta of options.desktopAllSessions) {
      if (meta.cliSessionId && matchedCliSessionIds.has(meta.cliSessionId)) {
        continue;
      }
      if (meta.completedTurns <= 0 && !meta.title) {
        continue;
      }
      const id = `claude-desktop:${meta.desktopSessionId}`;
      if (detailsById.has(id)) {
        continue;
      }

      const effectiveCwd = meta.gitRoot ?? meta.cwd;
      const startedIso = toSafeIsoString(meta.createdAtMs);
      const lastIso = toSafeIsoString(meta.lastActivityAtMs);

      detailsById.set(id, {
        id,
        provider: 'claude-desktop-code',
        providerLabel: 'Claude Desktop · Code',
        title: meta.title || 'Untitled Claude session',
        projectName: deriveProjectName(effectiveCwd, 'Claude Desktop'),
        cwd: effectiveCwd,
        accountId: meta.accountUuid,
        isActiveAccount: meta.isActiveAccount,
        model: meta.model,
        status: 'idle',
        isArchived: meta.isArchived,
        startedAt: startedIso,
        lastActivityAt: lastIso,
        workingDurationMs: 0,
        currentTaskStartedAt: null,
        taskCount: meta.completedTurns,
        tokens: emptyTokenBreakdown(),
        lastContextWindowTokens: 0,
        tokensAvailable: false,
        mcpCallCount: 0,
        measuredMcpCallCount: 0,
        mcpTokens: 0,
        blockedCount: 0,
        redactionCount: 0,
        tasks: [],
        modelUsage: [],
      });
    }

    if (!detected && options.desktopAllSessions.length === 0) {
      return null;
    }
    const calls = yield* this.recentCallSteps(countedTranscripts, weekStartMs(nowMs));
    return { ...calls, sessions };
  }

  /** A resumed or copied session repeats earlier calls in its own file, so ids decide here. */
  private *recentCallSteps(
    transcripts: readonly ClaudeTranscriptAccumulator[],
    sinceMs: number,
  ): Generator<void, Pick<SourceUsage, 'chats' | 'subagents'>> {
    const chatCalls = new Map<string, ModelCall>();
    const subagentCalls = new Map<string, ModelCall>();
    for (const transcript of transcripts) {
      yield;
      for (const [id, { call }] of transcript.seenMessages) {
        keepLongestCall(chatCalls, id, call, sinceMs);
      }
      for (const [id, call] of transcript.sidechainCalls) {
        keepLongestCall(subagentCalls, id, call, sinceMs);
      }
    }
    for (const transcript of this.subagentsByFile.values()) {
      yield;
      for (const [id, call] of transcript.calls) {
        keepLongestCall(subagentCalls, id, call, sinceMs);
      }
    }
    for (const id of chatCalls.keys()) {
      subagentCalls.delete(id);
    }
    return {
      chats: [yield* tallySteps(chatCalls.values())],
      subagents: [yield* tallySteps(subagentCalls.values())],
    };
  }

  private applyTranscriptLine(
    acc: ClaudeTranscriptAccumulator,
    line: string,
    knownServers: ReadonlySet<string>,
    redactor: SecretRedactor,
    fallbackMs: number,
  ): void {
    // Fast skip for non-conversational bulk snapshot/progress lines in multi-megabyte transcripts.
    if (
      !line.includes('"usage"') &&
      (line.includes('"file-history-snapshot"') ||
        line.includes('"type":"progress"') ||
        line.includes('"type": "progress"') ||
        line.includes('"queue-operation"'))
    ) {
      return;
    }

    // Fast path for huge tool_result lines (e.g. multi-MB base64 screenshots) without full JSON.parse.
    if (
      line.length > FAST_BULK_TOOL_RESULT_THRESHOLD &&
      !line.includes('"usage"') &&
      line.includes('"tool_result"')
    ) {
      const tsMatch = BULK_TIMESTAMP_RE.exec(line);
      const ownTsMs = parseEpochMs(tsMatch?.[1]);
      const tsMs = ownTsMs ?? (acc.lastActivityAtMs || fallbackMs);
      if (ownTsMs !== null && ownTsMs > acc.lastActivityAtMs) {
        acc.lastActivityAtMs = ownTsMs;
      }
      const currentTask = acc.tasks[acc.tasks.length - 1];
      if (currentTask) {
        recordTaskEventTimestamp(currentTask, tsMs);
      }
      const hasErr = line.includes('"is_error":true') || line.includes('"is_error": true');
      const matchedIds: string[] = [];
      BULK_TOOL_RESULT_ID_RE.lastIndex = 0;
      let idMatch = BULK_TOOL_RESULT_ID_RE.exec(line);
      while (idMatch !== null) {
        if (idMatch[1]) {
          matchedIds.push(idMatch[1]);
        }
        idMatch = BULK_TOOL_RESULT_ID_RE.exec(line);
      }
      if (matchedIds.length > 0) {
        const hasImage =
          line.includes('"type":"image"') ||
          line.includes('"type": "image"') ||
          line.includes('"media_type":"image/');
        const totalEstTokens = hasImage
          ? 1_600 * matchedIds.length
          : Math.max(0, Math.ceil((Buffer.byteLength(line, 'utf8') - 256) / 3.8));
        const perStepTokens = Math.round(totalEstTokens / matchedIds.length);
        for (const id of matchedIds) {
          this.closeOpenStep(acc, id, tsMs, hasErr, perStepTokens);
        }
      }
      return;
    }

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

    const safeObjSessionId = sanitizeIdentifierOrPath(obj.sessionId, redactor, 128);
    if (safeObjSessionId) {
      acc.sessionId = safeObjSessionId;
    }

    if (!acc.cwd) {
      const safeCwd = sanitizeIdentifierOrPath(obj.cwd, redactor, 2_048);
      if (safeCwd) {
        acc.cwd = safeCwd;
      }
    }

    const ownTsMs = parseEpochMs(obj.timestamp);
    const tsMs = ownTsMs ?? (acc.lastActivityAtMs || fallbackMs);
    if (acc.totalTaskCount === 0 && acc.tokens.totalModelTokens === 0 && tsMs < acc.startedAtMs) {
      acc.startedAtMs = tsMs;
    }
    if (ownTsMs !== null && ownTsMs > acc.lastActivityAtMs) {
      acc.lastActivityAtMs = ownTsMs;
    }

    const entryType = typeof obj.type === 'string' ? obj.type : '';

    if (entryType === 'custom-title' && typeof obj.customTitle === 'string') {
      const clean = sanitizeSessionTitle(obj.customTitle, redactor);
      if (clean) {
        acc.customTitle = clean;
      }
      return;
    }

    if (entryType === 'ai-title' && typeof obj.aiTitle === 'string') {
      const clean = sanitizeSessionTitle(obj.aiTitle, redactor);
      if (clean) {
        acc.aiTitle = clean;
      }
      return;
    }

    if (entryType === 'summary' && typeof obj.summary === 'string') {
      const clean = sanitizeSessionTitle(obj.summary, redactor);
      if (clean) {
        acc.summaryTitle = clean;
      }
      return;
    }

    if (entryType === 'system' && obj.subtype === 'turn_duration') {
      const currentTask = acc.tasks[acc.tasks.length - 1];
      if (currentTask && currentTask.status === 'working') {
        recordTaskEventTimestamp(currentTask, tsMs);
        const rawDur =
          typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)
            ? Math.max(0, Math.round(obj.durationMs))
            : currentTask.activeIntervalMs;
        const dur =
          rawDur <= MAX_REASONABLE_TURN_DURATION_MS ? rawDur : currentTask.activeIntervalMs;
        currentTask.status = 'completed';
        currentTask.endedAtMs = Math.max(currentTask.startedAtMs, tsMs);
        currentTask.explicitDurationMs = dur;
        acc.completedTurnsDurationMs += dur;
      }
      return;
    }

    if (entryType === 'user') {
      if (
        obj.isMeta === true ||
        obj.isSidechain === true ||
        obj.isCompactSummary === true
      ) {
        return;
      }
      const msg =
        obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
          ? (obj.message as Record<string, unknown>)
          : undefined;
      const content = msg?.content;

      let hasToolResult = false;
      const textFragments: string[] = [];

      if (typeof content === 'string') {
        if (!isBoilerplateContextMessage(content)) {
          textFragments.push(content);
        }
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== 'object') {
            continue;
          }
          const block = item as Record<string, unknown>;
          if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
            hasToolResult = true;
            const resultTokens = estimateToolPayloadTokens(block.content);
            this.closeOpenStep(
              acc,
              block.tool_use_id,
              tsMs,
              block.is_error === true,
              resultTokens,
            );
          } else if (
            block.type === 'text' &&
            typeof block.text === 'string' &&
            !isBoilerplateContextMessage(block.text)
          ) {
            textFragments.push(block.text);
          }
        }
      }

      const currentTask = acc.tasks[acc.tasks.length - 1];
      if (currentTask && hasToolResult) {
        recordTaskEventTimestamp(currentTask, tsMs);
      }

      if (!hasToolResult && textFragments.length > 0) {
        const cleanTitle = sanitizeSessionTitle(textFragments.join('\n'), redactor);
        if (!cleanTitle) {
          return;
        }
        if (!acc.firstPromptTitle) {
          acc.firstPromptTitle = cleanTitle;
        }
        this.closeWorkingTaskOnNextPrompt(acc);
        this.openNewTask(acc, cleanTitle, tsMs);
      }
      return;
    }

    if (entryType === 'assistant') {
      if (obj.isApiErrorMessage === true) {
        return;
      }
      const call = readModelCall(obj, redactor);
      const callId = messageId(obj) ?? `${acc.filePath}#${(acc.syntheticMsgSeq += 1)}`;
      if (obj.isSidechain === true) {
        if (call) {
          acc.sidechainCalls.set(callId, call);
        }
        return;
      }
      const msg =
        obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
          ? (obj.message as Record<string, unknown>)
          : undefined;
      if (!msg) {
        return;
      }

      if (
        typeof msg.model === 'string' &&
        msg.model.trim() &&
        !msg.model.startsWith('<synthetic')
      ) {
        acc.model = sanitizeIdentifierOrPath(msg.model, redactor, 128) ?? acc.model;
      }

      let currentTask = acc.tasks[acc.tasks.length - 1];
      if (!currentTask) {
        this.openNewTask(acc, acc.firstPromptTitle || 'Agent run', tsMs);
        currentTask = acc.tasks[acc.tasks.length - 1]!;
      }
      recordTaskEventTimestamp(currentTask, tsMs);

      if (call) {
        const { tokens } = call;
        const callPromptContext =
          tokens.newInputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
        if (callPromptContext > 0) {
          acc.lastContextWindowTokens = callPromptContext;
        }

        const prevEntry = acc.seenMessages.get(callId);
        if (prevEntry) {
          acc.modelUsage.add(prevEntry.call, -1);
          addTokensMutable(acc.tokens, prevEntry.call.tokens, -1);
          const ownerTask = acc.tasks.find((t) => t.taskNumber === prevEntry.taskNumber);
          if (ownerTask) {
            addTokensMutable(ownerTask.tokens, prevEntry.call.tokens, -1);
          }
        } else if (acc.seenMessages.size >= MAX_SEEN_MESSAGE_IDS) {
          const oldestKey = acc.seenMessages.keys().next().value;
          if (oldestKey !== undefined) {
            acc.seenMessages.delete(oldestKey);
          }
        }

        const targetTaskNumber = prevEntry?.taskNumber ?? currentTask.taskNumber;
        acc.seenMessages.set(callId, { taskNumber: targetTaskNumber, call });
        acc.modelUsage.add(call);
        addTokensMutable(acc.tokens, tokens, 1);
        // The task is gone once a long session drops its oldest ones; its tokens go to no other task.
        const targetTask = acc.tasks.find((t) => t.taskNumber === targetTaskNumber);
        if (targetTask) {
          addTokensMutable(targetTask.tokens, tokens, 1);
        }
      }

      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (!item || typeof item !== 'object') {
            continue;
          }
          const block = item as Record<string, unknown>;
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
            currentTask.hasAssistantTextReply = true;
          } else if (block.type === 'tool_use' && typeof block.name === 'string') {
            const toolUseId =
              typeof block.id === 'string' && block.id.trim()
                ? block.id.trim()
                : `step-${currentTask.taskNumber}-${currentTask.steps.length + 1}`;

            if (acc.openStepByToolUseId.has(toolUseId)) {
              continue;
            }

            const rawName = redactor.redactString(block.name.trim()).value;
            const parsedMcp = parseMcpToolIdentifier(rawName, knownServers);
            const step: MutableStep = {
              stepId: sanitizeIdentifierOrPath(toolUseId, redactor, 128) ?? 'step',
              toolUseId,
              kind: parsedMcp ? 'mcp' : 'builtin',
              rawToolName: rawName,
              toolName: parsedMcp ? parsedMcp.toolName : rawName,
              serverName: parsedMcp ? parsedMcp.serverName : null,
              summary: extractRedactedStepSummary(block.input, redactor),
              startedAtMs: tsMs,
              endedAtMs: null,
              durationMs: null,
              inputTokens: estimateToolPayloadTokens(block.input),
              outputTokens: 0,
              isError: false,
            };

            currentTask.hasAssistantTextReply = false;
            if (currentTask.steps.length < MAX_RETAINED_STEPS_PER_TASK) {
              const stepIdx = currentTask.steps.push(step) - 1;
              acc.openStepByToolUseId.set(toolUseId, {
                taskNumber: currentTask.taskNumber,
                stepIdx,
              });
            }
          }
        }
      }
    }
  }

  private openNewTask(acc: ClaudeTranscriptAccumulator, title: string, tsMs: number): void {
    acc.totalTaskCount += 1;
    if (acc.totalTaskCount === 1) {
      acc.startedAtMs = Math.min(acc.startedAtMs, tsMs);
    }
    const taskNumber = acc.totalTaskCount;
    acc.tasks.push({
      taskId: `task-${taskNumber}`,
      taskNumber,
      title,
      status: 'working',
      startedAtMs: tsMs,
      lastEventAtMs: tsMs,
      activeIntervalMs: 0,
      endedAtMs: null,
      explicitDurationMs: null,
      hasAssistantTextReply: false,
      tokens: emptyTokenBreakdown(),
      steps: [],
    });

    if (acc.tasks.length > MAX_RETAINED_TASKS_PER_SESSION) {
      acc.tasks.shift();
    }
  }

  private closeWorkingTaskOnNextPrompt(acc: ClaudeTranscriptAccumulator): void {
    const prev = acc.tasks[acc.tasks.length - 1];
    if (!prev || prev.status !== 'working') {
      return;
    }
    const endMs = Math.max(prev.startedAtMs, prev.lastEventAtMs);
    const dur = prev.activeIntervalMs;
    prev.status = 'completed';
    prev.endedAtMs = endMs;
    prev.explicitDurationMs = dur;
    acc.completedTurnsDurationMs += dur;
  }

  private closeOpenStep(
    acc: ClaudeTranscriptAccumulator,
    toolUseId: string,
    tsMs: number,
    isError: boolean,
    outputTokens = 0,
  ): void {
    const ref = acc.openStepByToolUseId.get(toolUseId);
    if (!ref) {
      return;
    }
    acc.openStepByToolUseId.delete(toolUseId);
    const task = acc.tasks.find((t) => t.taskNumber === ref.taskNumber);
    const step = task?.steps[ref.stepIdx];
    if (!step) {
      return;
    }
    step.endedAtMs = Math.max(step.startedAtMs, tsMs);
    step.durationMs = Math.min(
      MAX_ACTIVE_EVENT_GAP_MS,
      Math.max(0, step.endedAtMs - step.startedAtMs),
    );
    step.outputTokens += Math.max(0, outputTokens);
    step.isError = isError;
  }

  private materializeDetail(
    acc: ClaudeTranscriptAccumulator,
    subagents: ModelUsageTally,
    desktopMeta: ClaudeDesktopSessionMeta | undefined,
    knownServers: ReadonlySet<string>,
    nowMs: number,
  ): LocalSessionDetail {
    const lastActivityAtMs = acc.lastActivityAtMs || acc.startedAtMs;
    const provider: LocalSessionProvider = desktopMeta ? 'claude-desktop-code' : 'claude-code';
    const providerLabel = desktopMeta ? 'Claude Desktop · Code' : 'Claude Code';
    const effectiveCwd = desktopMeta?.gitRoot ?? desktopMeta?.cwd ?? acc.cwd;
    const title =
      desktopMeta?.title ||
      acc.customTitle ||
      acc.aiTitle ||
      acc.summaryTitle ||
      acc.firstPromptTitle ||
      'Untitled Claude session';

    let sessionIsWorking = false;
    let openTurnLiveElapsedMs = 0;
    let currentTaskStartedAt: string | null = null;

    const materializedTasks: LocalSessionTask[] = acc.tasks.map((t, idx) => {
      const isLatest = idx === acc.tasks.length - 1;
      const hasRecentOpenStep = t.steps.some(
        (s) => s.endedAtMs === null && nowMs - s.startedAtMs < OPEN_STEP_WORKING_WINDOW_MS,
      );
      const isActuallyWorking =
        isLatest &&
        t.status === 'working' &&
        (nowMs - lastActivityAtMs < OPEN_TURN_STALE_IDLE_MS ||
          (hasRecentOpenStep && !t.hasAssistantTextReply));

      let taskStatus: LocalSessionTask['status'] = t.status;
      let taskDurationMs: number;
      let endedAtIso: string | null =
        t.endedAtMs !== null ? toSafeIsoString(t.endedAtMs) : null;

      if (isActuallyWorking) {
        sessionIsWorking = true;
        taskStatus = 'working';
        const tailLiveGap = Math.min(
          OPEN_STEP_WORKING_WINDOW_MS,
          Math.max(0, nowMs - t.lastEventAtMs),
        );
        taskDurationMs = t.activeIntervalMs + tailLiveGap;
        openTurnLiveElapsedMs += taskDurationMs;
        currentTaskStartedAt = toSafeIsoString(t.startedAtMs);
      } else if (t.status === 'working') {
        taskStatus = 'completed';
        taskDurationMs = t.activeIntervalMs;
        endedAtIso = toSafeIsoString(Math.max(t.startedAtMs, t.lastEventAtMs));
        openTurnLiveElapsedMs += taskDurationMs;
      } else {
        taskDurationMs = t.explicitDurationMs ?? t.activeIntervalMs;
      }

      const steps: LocalTaskStep[] = t.steps.map((s) => {
        const reParsed =
          s.kind === 'mcp' ? parseMcpToolIdentifier(s.rawToolName, knownServers) : null;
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

      const mcpStepsCount = steps.filter((s) => s.kind === 'mcp').length;

      return {
        taskId: t.taskId,
        taskNumber: t.taskNumber,
        title: t.title,
        status: taskStatus,
        startedAt: toSafeIsoString(t.startedAtMs),
        endedAt: endedAtIso,
        durationMs: taskDurationMs,
        tokens: { ...t.tokens },
        mcpCallCount: mcpStepsCount,
        mcpTokens: 0,
        blockedCount: 0,
        redactionCount: 0,
        steps,
      };
    });

    materializedTasks.reverse();

    const totalMcpCalls = materializedTasks.reduce((sum, t) => sum + t.mcpCallCount, 0);
    const startedMs = desktopMeta
      ? Math.min(desktopMeta.createdAtMs, acc.startedAtMs)
      : acc.startedAtMs;
    const lastMs = desktopMeta
      ? Math.max(desktopMeta.lastActivityAtMs, lastActivityAtMs)
      : lastActivityAtMs;

    return {
      id: `claude:${acc.sessionId}`,
      provider,
      providerLabel,
      title,
      projectName: deriveProjectName(effectiveCwd, 'Claude Code'),
      cwd: effectiveCwd,
      accountId: desktopMeta?.accountUuid ?? null,
      isActiveAccount: desktopMeta ? desktopMeta.isActiveAccount : true,
      model: acc.model ?? desktopMeta?.model ?? null,
      status: sessionIsWorking ? 'working' : 'idle',
      isArchived: desktopMeta?.isArchived ?? false,
      startedAt: toSafeIsoString(startedMs),
      lastActivityAt: toSafeIsoString(lastMs),
      workingDurationMs: acc.completedTurnsDurationMs + openTurnLiveElapsedMs,
      currentTaskStartedAt,
      taskCount: Math.max(acc.totalTaskCount, desktopMeta?.completedTurns ?? 0),
      tokens: sumTokens(acc.tokens, [subagents]),
      lastContextWindowTokens: acc.lastContextWindowTokens,
      tokensAvailable: true,
      mcpCallCount: totalMcpCalls,
      measuredMcpCallCount: 0,
      mcpTokens: 0,
      blockedCount: 0,
      redactionCount: 0,
      tasks: materializedTasks,
      modelUsage: summarizeModelUsage(acc.modelUsage, [subagents]),
    };
  }
}
