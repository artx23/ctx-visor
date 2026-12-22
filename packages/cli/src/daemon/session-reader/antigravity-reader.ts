import { existsSync, lstatSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SecretRedactor } from '../../engines/secret-redactor.js';
import type {
  LocalSessionDetail,
  LocalSessionTask,
  LocalSessionTokenBreakdown,
  LocalTaskStep,
} from '../../shared/ipc-protocol.js';
import { estimateTokensFast } from '../../shared/token-estimate.js';
import {
  type FileReadCursor,
  ingestJsonlFile,
  isRealDirectory,
  mtimeMsOrZero,
} from './incremental-jsonl.js';
import {
  addTokensMutable,
  emptyTokenBreakdown,
  type ModelCall,
  ModelUsageTally,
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
  unwrapJsonStringLiteral,
} from './title-sanitizer.js';
import { type SessionUsage, type SourceUsage, withFilesOfWeek } from './usage-week.js';

const MAX_SCANNED_CONVERSATION_DIRS = 500;
const MAX_INDEXED_TRANSCRIPT_FILES = 120;
const MAX_SUBAGENT_FILES_PER_CONV = 64;
const MAX_SUBAGENT_JSON_BYTES = 256 * 1024;
const MAX_RETAINED_TASKS_PER_SESSION = 160;
const MAX_RETAINED_STEPS_PER_TASK = 120;
const MAX_SEEN_STEP_INDICES = 8_000;
const EFFORT_SUFFIX_RE = /(?<=.)-(minimal|low|medium|high|xhigh|max)$/;
const MAX_TRUNCATED_TOKEN_BONUS = 200_000;
const OPEN_TURN_STALE_IDLE_MS = 90_000;
const OPEN_STEP_WORKING_WINDOW_MS = 300_000;
const MAX_ACTIVE_EVENT_GAP_MS = 5 * 60_000;
const MAX_REASONABLE_TURN_DURATION_MS = 4 * 3_600_000;

const PROJECT_MARKERS = [
  '.git',
  'pnpm-workspace.yaml',
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
  'go.mod',
] as const;

const INTERNAL_AGENT_PATH_SEGMENTS = [
  '/.gemini/',
  '\\.gemini\\',
  '/.agents/',
  '\\.agents\\',
  '/.claude/',
  '\\.claude\\',
  '/.codex/',
  '\\.codex\\',
  '/.ctx-visor/',
  '\\.ctx-visor\\',
] as const;

const CREATED_AT_HEADER_RE = /^Created At:\s*([^\r\n]+)/m;
const COMPLETED_AT_HEADER_RE = /^Completed At:\s*([^\r\n]+)/m;
const TRUNCATED_BYTES_RE = /<truncated\s+(\d{1,12})\s+bytes>/g;
const STRIPPED_METADATA_BLOCKS_RE =
  /<(CONTEXT_SUMMARY|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;

interface AntigravityMutableStep {
  stepId: string;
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
  isRunning: boolean;
  isError: boolean;
}

interface AntigravityMutableTask {
  taskId: string;
  taskNumber: number;
  title: string;
  status: 'working' | 'completed' | 'aborted';
  startedAtMs: number;
  lastEventAtMs: number;
  activeIntervalMs: number;
  endedAtMs: number | null;
  explicitDurationMs: number | null;
  hasFinalModelReply: boolean;
  tokens: LocalSessionTokenBreakdown;
  steps: AntigravityMutableStep[];
}

interface PendingToolStepRef {
  taskNumber: number;
  stepIdx: number;
}

interface CachedSubagentDirMeta {
  mtimeMs: number;
  entryCount: number;
  subagentIds: string[];
  workspacePath: string | null;
}

interface AntigravityTranscriptAccumulator {
  conversationId: string;
  filePath: string;
  cursor?: FileReadCursor;
  inferredCwd: string | null;
  observedWorkspaceDirs: string[];
  model: string | null;
  startedAtMs: number;
  lastActivityAtMs: number;
  firstPromptTitle: string;
  explicitUserTurnCount: number;
  totalTaskCount: number;
  completedTurnsDurationMs: number;
  lastContextWindowTokens: number;
  tokens: LocalSessionTokenBreakdown;
  tasks: AntigravityMutableTask[];
  modelUsage: ModelUsageTally;
  seenUsageSteps: Map<number, { taskNumber: number; call: ModelCall }>;
  pendingToolStepQueue: PendingToolStepRef[];
}

function recordTaskEventTimestamp(task: AntigravityMutableTask, tsMs: number): void {
  if (tsMs > task.lastEventAtMs) {
    const gap = tsMs - task.lastEventAtMs;
    if (gap <= MAX_ACTIVE_EVENT_GAP_MS) {
      task.activeIntervalMs += gap;
    }
    task.lastEventAtMs = tsMs;
  }
}

function computeTaskActiveDurationMs(task: AntigravityMutableTask, endMs: number): number {
  if (task.explicitDurationMs !== null) {
    return Math.min(task.explicitDurationMs, MAX_REASONABLE_TURN_DURATION_MS);
  }
  const boundedSpan = Math.max(0, endMs - task.startedAtMs);
  if (boundedSpan <= MAX_ACTIVE_EVENT_GAP_MS) {
    return boundedSpan;
  }
  const tailGap = Math.max(0, endMs - task.lastEventAtMs);
  const activeTail = tailGap <= MAX_ACTIVE_EVENT_GAP_MS ? tailGap : 0;
  return Math.min(
    Math.max(task.activeIntervalMs + activeTail, 0),
    MAX_REASONABLE_TURN_DURATION_MS,
  );
}

function extractAntigravityUserPrompt(rawContent: string): string {
  const openTag = '<USER_REQUEST>';
  const closeTag = '</USER_REQUEST>';
  const openIdx = rawContent.lastIndexOf(openTag);
  if (openIdx >= 0) {
    const bodyStart = openIdx + openTag.length;
    const closeIdx = rawContent.indexOf(closeTag, bodyStart);
    if (closeIdx >= bodyStart) {
      return rawContent.slice(bodyStart, closeIdx).trim();
    }
    return rawContent.slice(bodyStart).trim();
  }
  return rawContent.replace(STRIPPED_METADATA_BLOCKS_RE, ' ').trim();
}

function decodeWorkspaceFileUri(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) {
    return null;
  }
  if (!trimmed.startsWith('file://')) {
    return trimmed;
  }
  try {
    return fileURLToPath(trimmed);
  } catch {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'file:' && parsed.pathname) {
        return decodeURIComponent(parsed.pathname);
      }
    } catch {
      // Ignore malformed URI.
    }
    return null;
  }
}

function isInternalAgentConfigPath(candidate: string): boolean {
  for (const seg of INTERNAL_AGENT_PATH_SEGMENTS) {
    if (candidate.includes(seg)) {
      return true;
    }
  }
  return false;
}

function findLocalProjectRoot(dirPath: string): string | null {
  // Never probe a network path (`\\host\share`) named by a transcript.
  if (/^[\\/]{2}/.test(dirPath)) {
    return null;
  }
  let current = dirPath;
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      if (!existsSync(current)) {
        return null;
      }
      for (const marker of PROJECT_MARKERS) {
        if (existsSync(join(current, marker))) {
          return current;
        }
      }
    } catch {
      return null;
    }
    const parent = dirname(current);
    if (!parent || parent === current || parent === '/' || /^[A-Za-z]:\\?$/.test(parent)) {
      break;
    }
    current = parent;
  }
  return null;
}

function computeCommonDirectoryPrefix(dirs: readonly string[]): string | null {
  if (dirs.length === 0) {
    return null;
  }
  const first = dirs[0]!;
  if (dirs.length === 1) {
    return first;
  }
  const isWin = first.includes('\\') && !first.includes('/');
  const splitRe = /[\\/]+/;
  const joinSep = isWin ? '\\' : '/';
  const leadingSlash = first.startsWith('/');
  let commonParts = first.split(splitRe).filter(Boolean);

  for (let i = 1; i < dirs.length; i += 1) {
    const parts = dirs[i]!.split(splitRe).filter(Boolean);
    let shared = 0;
    const limit = Math.min(commonParts.length, parts.length);
    while (shared < limit && commonParts[shared] === parts[shared]) {
      shared += 1;
    }
    if (shared < 2) {
      return first;
    }
    commonParts = commonParts.slice(0, shared);
  }

  return `${leadingSlash ? '/' : ''}${commonParts.join(joinSep)}`;
}

function unwrapToolCallArgs(rawArgs: unknown): Record<string, unknown> | null {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return null;
  }
  const src = rawArgs as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [k, v] of Object.entries(src)) {
    if (count >= 32) {
      break;
    }
    count += 1;
    if (typeof v === 'string') {
      out[k] = unwrapJsonStringLiteral(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function estimateGenericResultOutputTokens(rawContent: unknown): {
  tokens: number;
  createdAtMs: number | null;
  completedAtMs: number | null;
} {
  if (typeof rawContent !== 'string' || !rawContent) {
    return { tokens: 0, createdAtMs: null, completedAtMs: null };
  }

  const headSlice = rawContent.slice(0, 220);
  const createdMatch = CREATED_AT_HEADER_RE.exec(headSlice);
  const completedMatch = COMPLETED_AT_HEADER_RE.exec(headSlice);

  const createdParsed = createdMatch?.[1] ? Date.parse(createdMatch[1].trim()) : Number.NaN;
  const completedParsed = completedMatch?.[1] ? Date.parse(completedMatch[1].trim()) : Number.NaN;

  const createdAtMs = Number.isFinite(createdParsed) ? createdParsed : null;
  const completedAtMs = Number.isFinite(completedParsed) ? completedParsed : null;

  let body = rawContent;
  if (createdMatch) {
    const firstNl = body.indexOf('\n');
    if (firstNl >= 0) {
      body = body.slice(firstNl + 1);
    }
  }
  if (completedMatch && body.startsWith('Completed At:')) {
    const secondNl = body.indexOf('\n');
    if (secondNl >= 0) {
      body = body.slice(secondNl + 1);
    }
  }

  let truncatedBonusTokens = 0;
  TRUNCATED_BYTES_RE.lastIndex = 0;
  let match: RegExpExecArray | null = TRUNCATED_BYTES_RE.exec(body);
  while (match !== null) {
    const bytes = Number(match[1]);
    if (Number.isFinite(bytes) && bytes > 0) {
      truncatedBonusTokens = Math.min(
        MAX_TRUNCATED_TOKEN_BONUS,
        truncatedBonusTokens + Math.ceil(bytes / 4),
      );
    }
    match = TRUNCATED_BYTES_RE.exec(body);
  }

  return {
    tokens: estimateTokensFast(body) + truncatedBonusTokens,
    createdAtMs,
    completedAtMs,
  };
}

function createFreshAccumulator(
  conversationId: string,
  filePath: string,
  fallbackMs: number,
): AntigravityTranscriptAccumulator {
  return {
    conversationId,
    filePath,
    inferredCwd: null,
    observedWorkspaceDirs: [],
    model: null,
    startedAtMs: fallbackMs,
    // Filled from events only: copying or renaming a session changes the file time, not its age.
    lastActivityAtMs: 0,
    firstPromptTitle: '',
    explicitUserTurnCount: 0,
    totalTaskCount: 0,
    completedTurnsDurationMs: 0,
    lastContextWindowTokens: 0,
    tokens: emptyTokenBreakdown(),
    tasks: [],
    modelUsage: new ModelUsageTally(),
    seenUsageSteps: new Map(),
    pendingToolStepQueue: [],
  };
}

/** The model call a transcript step describes, or null when it used no tokens. */
function readModelCall(step: Record<string, unknown>, redactor: SecretRedactor): ModelCall | null {
  const tokens = emptyTokenBreakdown();
  addTokensMutable(tokens, {
    newInputTokens: toNonNegInt(step.input_tokens),
    cacheReadTokens: toNonNegInt(step.cache_read_tokens),
    cacheWriteTokens: toNonNegInt(step.cache_write_tokens ?? step.cache_creation_input_tokens),
    outputTokens: toNonNegInt(step.output_tokens),
    totalModelTokens: 0,
  });
  if (tokens.totalModelTokens === 0) {
    return null;
  }
  // Antigravity has no field for the effort; it is the end of the name: `gemini-4-carbon-high`.
  const name = sanitizeIdentifierOrPath(step.model, redactor, 128);
  const effort = name ? (EFFORT_SUFFIX_RE.exec(name)?.[1] ?? null) : null;
  const model = name && name.replace(EFFORT_SUFFIX_RE, '');
  return { model, effort, atMs: parseEpochMs(step.created_at) ?? 0, tokens };
}

function applySubagentLine(acc: SubagentTranscript, line: string, redactor: SecretRedactor): void {
  if (!line.includes('_tokens"') || !/"(?:PLANNER_RESPONSE|CHECKPOINT)"/.test(line)) {
    return;
  }
  const step = JSON.parse(line) as Record<string, unknown>;
  if (step.type !== 'PLANNER_RESPONSE' && step.type !== 'CHECKPOINT') {
    return;
  }
  const call = readModelCall(step, redactor);
  if (call) {
    const { step_index: index } = step;
    acc.calls.set(Number.isInteger(index) ? `step-${index}` : `line-${acc.calls.size}`, call);
  }
}

export class AntigravitySessionIndex {
  private readonly byFile = new Map<string, AntigravityTranscriptAccumulator>();
  private readonly subagentsByFile = new Map<string, SubagentTranscript>();
  private readonly subagentDirCache = new Map<string, CachedSubagentDirMeta>();

  public clear(): void {
    this.byFile.clear();
    this.subagentsByFile.clear();
    this.subagentDirCache.clear();
  }

  /**
   * Adds every session to `detailsById`, newest first and only once its file is read to the end, so
   * partly counted sessions are never shown. Returns null when this source is not on the machine.
   */
  public *scanSteps(options: {
    antigravityBrainDir: string | undefined;
    knownServers: ReadonlySet<string>;
    redactor: SecretRedactor;
    nowMs: number;
    detailsById: Map<string, LocalSessionDetail>;
    progress: SessionScanProgress;
  }): Generator<void, SourceUsage | null> {
    const { nowMs, detailsById, progress } = options;

    if (!options.antigravityBrainDir || !existsSync(options.antigravityBrainDir)) {
      this.clear();
      return null;
    }

    // An error here fails the source, and it keeps what it had before.
    const brainEntries = readdirSync(options.antigravityBrainDir, { withFileTypes: true }).filter(
      (d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.'),
    );

    const subagentConversationIds = new Set<string>();
    const subagentIdsByConversationId = new Map<string, readonly string[]>();
    const workspaceByConversationId = new Map<string, string>();
    const activeSubagentDirs = new Set<string>();
    const candidates: Array<{
      conversationId: string;
      filePath: string;
      mtimeMs: number;
    }> = [];

    // Folder names are random ids, so pick the most recently written conversations, not the first.
    const conversationDirs: Array<{
      name: string;
      convRoot: string;
      transcriptPath: string;
      mtimeMs: number;
    }> = [];
    for (const { name } of brainEntries) {
      const convRoot = join(options.antigravityBrainDir, name);
      const transcriptPath = join(convRoot, '.system_generated', 'logs', 'transcript.jsonl');
      const mtimeMs = mtimeMsOrZero(transcriptPath);
      conversationDirs.push({ name, convRoot, transcriptPath, mtimeMs });
      yield;
    }
    const boundedDirs = conversationDirs
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_SCANNED_CONVERSATION_DIRS);
    for (const { name: conversationId, convRoot, transcriptPath } of boundedDirs) {
      yield;
      const generatedDir = join(convRoot, '.system_generated');
      if (!isRealDirectory(generatedDir) || !isRealDirectory(join(generatedDir, 'logs'))) {
        continue;
      }
      const subagentsDir = join(generatedDir, 'subagents');
      activeSubagentDirs.add(subagentsDir);

      const subMeta = this.readSubagentDirMeta(subagentsDir, options.redactor);
      if (subMeta) {
        subagentIdsByConversationId.set(conversationId, subMeta.subagentIds);
        for (const subId of subMeta.subagentIds) {
          subagentConversationIds.add(subId);
        }
        if (subMeta.workspacePath) {
          workspaceByConversationId.set(conversationId, subMeta.workspacePath);
        }
      }

      try {
        const lst = lstatSync(transcriptPath);
        if (!lst.isSymbolicLink() && lst.isFile() && lst.size > 0) {
          candidates.push({
            conversationId,
            filePath: transcriptPath,
            mtimeMs: lst.mtimeMs,
          });
        }
      } catch {
        // Conversation directory may have no transcript yet.
      }
    }

    for (const cachedSubDir of Array.from(this.subagentDirCache.keys())) {
      if (!activeSubagentDirs.has(cachedSubDir)) {
        this.subagentDirCache.delete(cachedSubDir);
      }
    }

    const topLevelCandidates = candidates.filter(
      (c) => !subagentConversationIds.has(c.conversationId),
    );
    topLevelCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const activeSlice = withFilesOfWeek(topLevelCandidates, MAX_INDEXED_TRANSCRIPT_FILES, nowMs);
    progress.filesTotal = activeSlice.length;
    const activePaths = new Set(activeSlice.map((c) => c.filePath));

    for (const cachedPath of Array.from(this.byFile.keys())) {
      if (!activePaths.has(cachedPath)) {
        this.byFile.delete(cachedPath);
      }
    }

    const transcriptPathById = new Map(candidates.map((c) => [c.conversationId, c.filePath]));
    const activeSubagentPaths = new Set<string>();
    const chats: ModelUsageTally[] = [];
    const subagentUsageByFile = new Map<string, ModelUsageTally>();
    const sessions = new Map<string, SessionUsage>();

    for (const item of activeSlice) {
      yield;
      progress.filesStarted += 1;
      const safeConvId =
        sanitizeIdentifierOrPath(item.conversationId, options.redactor, 128) ?? 'conversation';
      const safeFallbackMs = clampEpochMs(item.mtimeMs, nowMs);
      const acc = yield* ingestJsonlFile<AntigravityTranscriptAccumulator>({
        filePath: item.filePath,
        byFile: this.byFile,
        createFresh: () => createFreshAccumulator(safeConvId, item.filePath, safeFallbackMs),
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

      // Skip background subagent transcripts that have zero explicit user turns.
      if (acc.explicitUserTurnCount === 0) {
        subagentUsageByFile.set(item.filePath, acc.modelUsage);
        continue;
      }
      chats.push(acc.modelUsage);

      const subagents: ModelUsageTally[] = [];
      // A subagent can start its own. The set grows while it is walked, and visits each one once.
      const family = new Set([item.conversationId]);
      for (const conversationId of family) {
        for (const subagentId of subagentIdsByConversationId.get(conversationId) ?? []) {
          family.add(subagentId);
        }
        const filePath = transcriptPathById.get(conversationId);
        if (conversationId === item.conversationId || !filePath) {
          continue;
        }
        yield;
        activeSubagentPaths.add(filePath);
        const subagent = yield* ingestJsonlFile<SubagentTranscript>({
          filePath,
          byFile: this.subagentsByFile,
          createFresh: () => ({ calls: new Map() }),
          applyLine: (target, line) => applySubagentLine(target, line, options.redactor),
        });
        if (subagent) {
          const usage = ModelUsageTally.of(subagent.calls.values());
          subagents.push(usage);
          subagentUsageByFile.set(filePath, usage);
        }
      }

      const authoritativeWorkspace = workspaceByConversationId.get(item.conversationId) ?? null;
      const detail = this.materializeDetail(
        acc,
        subagents,
        authoritativeWorkspace,
        options.knownServers,
        options.redactor,
        nowMs,
      );
      // Copied transcripts share one session id; keep the copy with the latest activity.
      const existing = detailsById.get(detail.id);
      if (!existing || detail.lastActivityAt > existing.lastActivityAt) {
        detailsById.set(detail.id, detail);
        sessions.set(detail.id, {
          title: detail.title,
          tallies: [acc.modelUsage, ...subagents],
        });
      }
    }

    for (const cachedPath of Array.from(this.subagentsByFile.keys())) {
      if (!activeSubagentPaths.has(cachedPath)) {
        this.subagentsByFile.delete(cachedPath);
      }
    }

    return { chats, subagents: Array.from(subagentUsageByFile.values()), sessions };
  }

  private readSubagentDirMeta(
    subagentsDir: string,
    redactor: SecretRedactor,
  ): CachedSubagentDirMeta | null {
    let dirStat;
    try {
      dirStat = lstatSync(subagentsDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        this.subagentDirCache.delete(subagentsDir);
        return null;
      }
    } catch {
      this.subagentDirCache.delete(subagentsDir);
      return null;
    }

    let entries: Dirent[];
    try {
      entries = readdirSync(subagentsDir, { withFileTypes: true }).filter(
        (e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith('.json'),
      );
    } catch {
      return null;
    }

    const cached = this.subagentDirCache.get(subagentsDir);
    if (cached && cached.mtimeMs === dirStat.mtimeMs && cached.entryCount === entries.length) {
      return cached;
    }

    const subagentIds: string[] = [];
    let workspacePath: string | null = null;

    for (const entry of entries.slice(0, MAX_SUBAGENT_FILES_PER_CONV)) {
      const fullPath = join(subagentsDir, entry.name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_SUBAGENT_JSON_BYTES) {
          continue;
        }
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as Record<string, unknown>;
        if (typeof parsed.conversationId === 'string' && parsed.conversationId.trim()) {
          subagentIds.push(parsed.conversationId.trim());
        }
        if (!workspacePath && Array.isArray(parsed.workspaceUris)) {
          for (const rawUri of parsed.workspaceUris) {
            if (typeof rawUri === 'string') {
              const decoded = decodeWorkspaceFileUri(rawUri);
              const safePath = sanitizeIdentifierOrPath(decoded, redactor, 2_048);
              if (safePath) {
                workspacePath = safePath;
                break;
              }
            }
          }
        }
      } catch {
        // Ignore unreadable subagent descriptor.
      }
    }

    const nextMeta: CachedSubagentDirMeta = {
      mtimeMs: dirStat.mtimeMs,
      entryCount: entries.length,
      subagentIds,
      workspacePath,
    };
    this.subagentDirCache.set(subagentsDir, nextMeta);
    return nextMeta;
  }

  private applyTranscriptLine(
    acc: AntigravityTranscriptAccumulator,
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

    const ownTsMs = parseEpochMs(obj.created_at);
    const tsMs = ownTsMs ?? (acc.lastActivityAtMs || fallbackMs);
    if (acc.totalTaskCount === 0 && acc.tokens.totalModelTokens === 0 && tsMs < acc.startedAtMs) {
      acc.startedAtMs = tsMs;
    }
    if (ownTsMs !== null && ownTsMs > acc.lastActivityAtMs) {
      acc.lastActivityAtMs = ownTsMs;
    }

    const source = typeof obj.source === 'string' ? obj.source : '';
    const stepType = typeof obj.type === 'string' ? obj.type : '';
    const status = typeof obj.status === 'string' ? obj.status : '';
    const stepIndex =
      typeof obj.step_index === 'number' && Number.isInteger(obj.step_index) && obj.step_index >= 0
        ? obj.step_index
        : null;

    if (source === 'USER_EXPLICIT' || stepType === 'USER_INPUT') {
      const rawContent = typeof obj.content === 'string' ? obj.content : '';
      const promptText = extractAntigravityUserPrompt(rawContent);
      if (isBoilerplateContextMessage(promptText)) {
        return;
      }

      const cleanTitle = sanitizeSessionTitle(promptText, redactor);
      acc.explicitUserTurnCount += 1;
      if (!acc.firstPromptTitle && cleanTitle) {
        acc.firstPromptTitle = cleanTitle;
      }

      this.closeOpenTaskIfAny(acc, tsMs);
      acc.pendingToolStepQueue.length = 0;

      acc.totalTaskCount += 1;
      if (acc.totalTaskCount === 1) {
        acc.startedAtMs = Math.min(acc.startedAtMs, tsMs);
      }

      const taskNumber = acc.totalTaskCount;
      acc.tasks.push({
        taskId: `task-${taskNumber}`,
        taskNumber,
        title: cleanTitle || `Task #${taskNumber}`,
        status: 'working',
        startedAtMs: tsMs,
        lastEventAtMs: tsMs,
        activeIntervalMs: 0,
        endedAtMs: null,
        explicitDurationMs: null,
        hasFinalModelReply: false,
        tokens: emptyTokenBreakdown(),
        steps: [],
      });

      if (acc.tasks.length > MAX_RETAINED_TASKS_PER_SESSION) {
        acc.tasks.shift();
      }
      return;
    }

    if (stepType === 'CHECKPOINT') {
      const current = acc.tasks[acc.tasks.length - 1];
      if (current) {
        recordTaskEventTimestamp(current, tsMs);
      }
      this.recordModelCall(
        acc,
        stepIndex,
        readModelCall(obj, redactor),
        current?.taskNumber ?? 0,
        false,
      );
      return;
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const safeModel = sanitizeIdentifierOrPath(obj.model, redactor, 128);
      if (safeModel) {
        acc.model = safeModel;
      }

      // Close any preceding unclosed background tool steps when the planner resumes.
      if (acc.pendingToolStepQueue.length > 0) {
        for (const pending of acc.pendingToolStepQueue) {
          const owner = acc.tasks.find((t) => t.taskNumber === pending.taskNumber);
          const step = owner?.steps[pending.stepIdx];
          if (step && step.endedAtMs === null) {
            step.endedAtMs = Math.max(step.startedAtMs, tsMs);
            step.durationMs = Math.max(0, step.endedAtMs - step.startedAtMs);
            step.isRunning = false;
          }
        }
        acc.pendingToolStepQueue.length = 0;
      }

      const current = acc.tasks[acc.tasks.length - 1];
      if (current) {
        recordTaskEventTimestamp(current, tsMs);
      }

      this.recordModelCall(
        acc,
        stepIndex,
        readModelCall(obj, redactor),
        current?.taskNumber ?? 0,
        true,
      );

      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      if (toolCalls.length === 0) {
        if (current && (status === 'DONE' || status === 'ERROR')) {
          current.hasFinalModelReply = true;
        }
        return;
      }

      if (!current) {
        return;
      }
      current.hasFinalModelReply = false;

      for (let i = 0; i < toolCalls.length; i += 1) {
        const rawCall = toolCalls[i];
        if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) {
          continue;
        }
        const callObj = rawCall as Record<string, unknown>;
        const rawName =
          sanitizeIdentifierOrPath(callObj.name, redactor, 512) ?? 'tool';
        const unwrappedArgs = unwrapToolCallArgs(callObj.args);

        this.observeWorkspaceCandidateFromArgs(acc, rawName, unwrappedArgs, redactor);

        const parsedMcp = parseMcpToolIdentifier(rawName, knownServers);
        const kind: 'mcp' | 'builtin' = parsedMcp ? 'mcp' : 'builtin';
        const serverName = parsedMcp ? parsedMcp.serverName : null;
        const toolName = parsedMcp ? parsedMcp.toolName : rawName;

        if (current.steps.length < MAX_RETAINED_STEPS_PER_TASK) {
          const stepId =
            stepIndex !== null
              ? `ag-${stepIndex}-${i}`
              : `ag-${current.taskNumber}-${current.steps.length + 1}`;
          const stepIdx =
            current.steps.push({
              stepId,
              kind,
              rawToolName: rawName,
              toolName,
              serverName,
              summary: extractRedactedStepSummary(unwrappedArgs, redactor),
              startedAtMs: tsMs,
              endedAtMs: null,
              durationMs: null,
              inputTokens: estimateToolPayloadTokens(unwrappedArgs),
              outputTokens: 0,
              isRunning: true,
              isError: status === 'ERROR',
            }) - 1;
          acc.pendingToolStepQueue.push({ taskNumber: current.taskNumber, stepIdx });
        }
      }
      return;
    }

    if (source === 'MODEL' && stepType === 'GENERIC') {
      const current = acc.tasks[acc.tasks.length - 1];
      if (current) {
        recordTaskEventTimestamp(current, tsMs);
      }

      const pendingRef = acc.pendingToolStepQueue.shift();
      if (!pendingRef) {
        return;
      }

      const owner = acc.tasks.find((t) => t.taskNumber === pendingRef.taskNumber);
      const step = owner?.steps[pendingRef.stepIdx];
      if (!step) {
        return;
      }

      const parsedOut = estimateGenericResultOutputTokens(obj.content);
      const effectiveStartMs =
        parsedOut.createdAtMs !== null
          ? clampEpochMs(parsedOut.createdAtMs, step.startedAtMs)
          : step.startedAtMs;
      step.startedAtMs = effectiveStartMs;
      step.outputTokens += parsedOut.tokens;

      const isStepError =
        status === 'ERROR' ||
        Boolean(obj.error) ||
        (typeof obj.exit_code === 'number' && obj.exit_code !== 0);
      if (isStepError) {
        step.isError = true;
      }

      if (status === 'RUNNING' && parsedOut.completedAtMs === null) {
        step.isRunning = true;
        step.endedAtMs = null;
        step.durationMs = null;
      } else {
        const rawEndMs =
          parsedOut.completedAtMs !== null
            ? clampEpochMs(parsedOut.completedAtMs, tsMs)
            : tsMs;
        step.endedAtMs = Math.max(step.startedAtMs, rawEndMs);
        step.durationMs = Math.max(0, step.endedAtMs - step.startedAtMs);
        step.isRunning = false;
        if (owner && step.endedAtMs > acc.lastActivityAtMs) {
          acc.lastActivityAtMs = step.endedAtMs;
          recordTaskEventTimestamp(owner, step.endedAtMs);
        }
      }
      return;
    }

    if (source === 'SYSTEM') {
      const current = acc.tasks[acc.tasks.length - 1];
      if (current) {
        recordTaskEventTimestamp(current, tsMs);
      }
    }
  }

  private recordModelCall(
    acc: AntigravityTranscriptAccumulator,
    stepIndex: number | null,
    call: ModelCall | null,
    targetTaskNumber: number,
    updateContextWindow: boolean,
  ): void {
    if (!call) {
      return;
    }
    const { tokens } = call;

    if (updateContextWindow) {
      const contextSize = tokens.newInputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
      if (contextSize > 0) {
        acc.lastContextWindowTokens = contextSize;
      }
    }

    let taskNumber = targetTaskNumber;
    if (stepIndex !== null) {
      const prev = acc.seenUsageSteps.get(stepIndex);
      if (prev) {
        taskNumber = prev.taskNumber;
        acc.modelUsage.add(prev.call, -1);
        addTokensMutable(acc.tokens, prev.call.tokens, -1);
        const prevTask = acc.tasks.find((t) => t.taskNumber === prev.taskNumber);
        if (prevTask) {
          addTokensMutable(prevTask.tokens, prev.call.tokens, -1);
        }
      } else if (acc.seenUsageSteps.size >= MAX_SEEN_STEP_INDICES) {
        const oldestKey = acc.seenUsageSteps.keys().next().value;
        if (oldestKey !== undefined) {
          acc.seenUsageSteps.delete(oldestKey);
        }
      }
      acc.seenUsageSteps.set(stepIndex, { taskNumber, call });
    }

    acc.modelUsage.add(call);
    addTokensMutable(acc.tokens, tokens, 1);
    const owner = acc.tasks.find((t) => t.taskNumber === taskNumber);
    if (owner) {
      addTokensMutable(owner.tokens, tokens, 1);
    }
  }

  private observeWorkspaceCandidateFromArgs(
    acc: AntigravityTranscriptAccumulator,
    toolName: string,
    args: Record<string, unknown> | null,
    redactor: SecretRedactor,
  ): void {
    if (acc.inferredCwd || !args) {
      return;
    }

    if (typeof args.Cwd === 'string' && args.Cwd.trim()) {
      const rawCwd = args.Cwd.trim();
      if (!isInternalAgentConfigPath(rawCwd)) {
        const localRoot = findLocalProjectRoot(rawCwd);
        acc.inferredCwd = sanitizeIdentifierOrPath(localRoot ?? rawCwd, redactor, 2_048);
        return;
      }
    }

    if (
      (toolName === 'edit_file' || toolName === 'write_file' || toolName === 'read_file') &&
      typeof args.Path === 'string' &&
      args.Path.trim()
    ) {
      const rawFilePath = args.Path.trim();
      if (
        (!rawFilePath.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(rawFilePath)) ||
        isInternalAgentConfigPath(rawFilePath)
      ) {
        return;
      }
      const parentDir = dirname(rawFilePath);
      if (!parentDir || parentDir === '.' || parentDir === sep) {
        return;
      }
      const localRoot = findLocalProjectRoot(parentDir);
      if (localRoot) {
        acc.inferredCwd = sanitizeIdentifierOrPath(localRoot, redactor, 2_048);
        return;
      }
      if (acc.observedWorkspaceDirs.length < 8 && !acc.observedWorkspaceDirs.includes(parentDir)) {
        acc.observedWorkspaceDirs.push(parentDir);
      }
    }
  }

  private closeOpenTaskIfAny(acc: AntigravityTranscriptAccumulator, nextTurnStartMs: number): void {
    const prev = acc.tasks[acc.tasks.length - 1];
    if (!prev || prev.status !== 'working') {
      return;
    }
    const endMs = Math.max(prev.startedAtMs, Math.min(prev.lastEventAtMs, nextTurnStartMs));
    const dur = computeTaskActiveDurationMs(prev, endMs);
    prev.status = 'completed';
    prev.endedAtMs = endMs;
    prev.explicitDurationMs = dur;
    acc.completedTurnsDurationMs += dur;

    for (const step of prev.steps) {
      if (step.endedAtMs === null) {
        step.endedAtMs = Math.max(step.startedAtMs, endMs);
        step.durationMs = Math.max(0, step.endedAtMs - step.startedAtMs);
        step.isRunning = false;
      }
    }
  }

  private materializeDetail(
    acc: AntigravityTranscriptAccumulator,
    subagents: readonly ModelUsageTally[],
    authoritativeWorkspace: string | null,
    knownServers: ReadonlySet<string>,
    redactor: SecretRedactor,
    nowMs: number,
  ): LocalSessionDetail {
    const lastActivityAtMs = acc.lastActivityAtMs || acc.startedAtMs;
    const fallbackInferred =
      acc.inferredCwd ??
      sanitizeIdentifierOrPath(
        computeCommonDirectoryPrefix(acc.observedWorkspaceDirs),
        redactor,
        2_048,
      );
    const effectiveCwd = authoritativeWorkspace ?? fallbackInferred ?? null;
    const title = acc.firstPromptTitle || 'Untitled Antigravity session';

    let sessionIsWorking = false;
    let openTurnDurationContributionMs = 0;
    let currentTaskStartedAt: string | null = null;

    const materializedTasks: LocalSessionTask[] = acc.tasks.map((t, idx) => {
      const isLatest = idx === acc.tasks.length - 1;
      const hasOpenRunningStep = t.steps.some(
        (s) => s.endedAtMs === null && nowMs - s.startedAtMs < OPEN_STEP_WORKING_WINDOW_MS,
      );
      const isRecentActive = nowMs - lastActivityAtMs < OPEN_TURN_STALE_IDLE_MS;

      const isActuallyWorking =
        isLatest &&
        t.status === 'working' &&
        (hasOpenRunningStep || (!t.hasFinalModelReply && isRecentActive));

      let taskStatus: 'working' | 'completed' | 'aborted' = t.status;
      let taskDurationMs: number;
      let endedAtIso: string | null =
        t.endedAtMs !== null ? toSafeIsoString(t.endedAtMs) : null;

      if (isActuallyWorking) {
        taskStatus = 'working';
        sessionIsWorking = true;
        taskDurationMs = computeTaskActiveDurationMs(t, Math.max(t.startedAtMs, nowMs));
        openTurnDurationContributionMs = taskDurationMs;
        currentTaskStartedAt = toSafeIsoString(t.startedAtMs);
      } else if (t.status === 'working') {
        taskStatus = 'completed';
        const effectiveEndMs = Math.max(t.startedAtMs, t.lastEventAtMs);
        taskDurationMs = computeTaskActiveDurationMs(t, effectiveEndMs);
        endedAtIso = toSafeIsoString(effectiveEndMs);
        openTurnDurationContributionMs += taskDurationMs;
      } else {
        taskDurationMs = computeTaskActiveDurationMs(
          t,
          Math.max(t.startedAtMs, t.endedAtMs ?? t.lastEventAtMs),
        );
      }

      const steps: LocalTaskStep[] = t.steps.map((s) => {
        const reParsed =
          s.kind === 'mcp' ? parseMcpToolIdentifier(s.rawToolName, knownServers) : null;
        const resolvedEndedMs =
          s.endedAtMs !== null
            ? s.endedAtMs
            : !isActuallyWorking
              ? Math.max(s.startedAtMs, t.lastEventAtMs)
              : null;
        const resolvedDurationMs =
          s.durationMs !== null
            ? s.durationMs
            : resolvedEndedMs !== null
              ? Math.max(0, resolvedEndedMs - s.startedAtMs)
              : null;

        return {
          stepId: s.stepId,
          kind: s.kind,
          toolName: reParsed ? reParsed.toolName : s.toolName,
          serverName: reParsed ? reParsed.serverName : s.serverName,
          summary: s.summary,
          startedAt: toSafeIsoString(s.startedAtMs),
          endedAt: resolvedEndedMs !== null ? toSafeIsoString(resolvedEndedMs) : null,
          durationMs: resolvedDurationMs,
          inputTokens: s.inputTokens,
          outputTokens: s.outputTokens,
          stepTokens: s.inputTokens + s.outputTokens,
          isError: s.isError,
          firewallCall: null,
        };
      });

      const mcpStepsCount = steps.reduce((cnt, s) => cnt + (s.kind === 'mcp' ? 1 : 0), 0);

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

    return {
      id: `antigravity:${acc.conversationId}`,
      provider: 'antigravity',
      providerLabel: 'Antigravity',
      title,
      projectName: deriveProjectName(effectiveCwd, 'Antigravity'),
      cwd: effectiveCwd,
      accountId: null,
      isActiveAccount: true,
      model: acc.model,
      status: sessionIsWorking ? 'working' : 'idle',
      isArchived: false,
      startedAt: toSafeIsoString(acc.startedAtMs),
      lastActivityAt: toSafeIsoString(lastActivityAtMs),
      workingDurationMs: acc.completedTurnsDurationMs + openTurnDurationContributionMs,
      currentTaskStartedAt,
      taskCount: acc.totalTaskCount,
      tokens: sumTokens(acc.tokens, subagents),
      lastContextWindowTokens: acc.lastContextWindowTokens,
      tokensAvailable: true,
      mcpCallCount: totalMcpCalls,
      measuredMcpCallCount: 0,
      mcpTokens: 0,
      blockedCount: 0,
      redactionCount: 0,
      tasks: materializedTasks,
      modelUsage: summarizeModelUsage(acc.modelUsage, subagents),
    };
  }
}
