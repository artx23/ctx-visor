import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { decodeStrictUtf8, readRegularFileOutcome } from '../config-discovery/atomic-fs.js';
import {
  applyPatchesWithAtomicBackup,
  listBackupSnapshots,
  resolveRealPath,
  restoreAllBackupSnapshots,
  restoreBackupSnapshot,
  type PendingFilePatch,
  type RestoreSnapshotResult,
} from '../config-discovery/backup-manager.js';
import {
  computeConfigPatchForTarget,
  inspectAllAgentConfigs,
  SUPPORTED_AGENTS,
} from '../config-discovery/discovery.js';
import {
  detectEphemeralEntrypointWarning,
  inspectLocalShim,
  installLocalShim,
  resolveWrapperInvocationSpec,
} from '../config-discovery/shim-manager.js';
import type { AgentKind } from '../config-discovery/types.js';
import { createDefaultPolicyConfig, savePolicyConfigAtomic } from '../engines/policy-store.js';
import { SecretRedactor } from '../engines/secret-redactor.js';
import { getVisorPaths, resolveVisorHome } from '../shared/paths.js';
import { sanitizeTerminalText } from '../shared/wrap-validation.js';

export interface CommandIo {
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
}

export interface InitCommandOptions {
  yes: boolean;
  dryRun: boolean;
  agents?: string[];
  servers?: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
  binEntryPath?: string;
  confirm?: (question: string) => Promise<boolean>;
  io: CommandIo;
}

export interface RestoreCommandOptions {
  list: boolean;
  all?: boolean;
  backupId?: string;
  force: boolean;
  dryRun: boolean;
  env: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  io: CommandIo;
}

function sanitizeOutput(redactor: SecretRedactor, text: string): string {
  return sanitizeTerminalText(redactor.redactString(text).value);
}

function parseAgentFilter(
  rawAgents?: string[],
): { ok: true; filter?: Set<AgentKind> } | { ok: false; error: string } {
  if (!rawAgents || rawAgents.length === 0) {
    return { ok: true };
  }
  const valid = new Set<string>(SUPPORTED_AGENTS);
  const selected = new Set<AgentKind>();
  for (const item of rawAgents) {
    const parts = item.split(',');
    for (const part of parts) {
      const normalized = part.trim().toLowerCase();
      if (!normalized) {
        return {
          ok: false,
          error: `Empty --agent value is not allowed. Expected one of: ${SUPPORTED_AGENTS.join(', ')}.`,
        };
      }
      if (!valid.has(normalized)) {
        return {
          ok: false,
          error: `Unknown --agent value "${normalized}". Expected one of: ${SUPPORTED_AGENTS.join(', ')}.`,
        };
      }
      selected.add(normalized as AgentKind);
    }
  }
  if (selected.size === 0) {
    return {
      ok: false,
      error: `Empty --agent value is not allowed. Expected one of: ${SUPPORTED_AGENTS.join(', ')}.`,
    };
  }
  return { ok: true, filter: selected };
}

function parseServerFilter(
  rawServers?: string[],
): { ok: true; filter?: Set<string> } | { ok: false; error: string } {
  if (!rawServers || rawServers.length === 0) {
    return { ok: true };
  }
  const selected = new Set<string>();
  for (const item of rawServers) {
    const parts = item.split(',');
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) {
        return {
          ok: false,
          error: 'Empty --server value is not allowed.',
        };
      }
      selected.add(trimmed);
    }
  }
  if (selected.size === 0) {
    return {
      ok: false,
      error: 'Empty --server value is not allowed.',
    };
  }
  return { ok: true, filter: selected };
}

async function promptInteractiveConfirm(question: string, io: CommandIo): Promise<boolean> {
  const input = io.stdin ?? process.stdin;
  const rl = createInterface({
    input,
    output: io.stdout as NodeJS.WritableStream,
  });
  try {
    const answer = await rl.question(question);
    const clean = answer.trim().toLowerCase();
    return clean === 'y' || clean === 'yes';
  } finally {
    rl.close();
  }
}

function renderRestoreSnapshotResult(
  redactor: SecretRedactor,
  result: RestoreSnapshotResult,
  io: CommandIo,
): void {
  io.stdout.write(
    `${result.dryRun ? 'Dry-run restore' : 'Restore'} from backup snapshot ${sanitizeOutput(redactor, result.backupId)}:\n`,
  );
  for (const outcome of result.outcomes) {
    const detail = outcome.reason ? ` — ${sanitizeOutput(redactor, outcome.reason)}` : '';
    io.stdout.write(
      `  [${outcome.status}] ${outcome.agent}: ${sanitizeOutput(redactor, outcome.originalPath)}${detail}\n`,
    );
  }
}

/** The last finished step for each file counts: an older snapshot may have unwrapped the rest. */
function renderStillWrappedServers(
  redactor: SecretRedactor,
  results: readonly RestoreSnapshotResult[],
  restoredAll: boolean,
  io: CommandIo,
): void {
  const byPath = new Map<string, string[]>();
  for (const { originalPath, stillWrappedServers } of results.flatMap((r) => r.outcomes)) {
    if (stillWrappedServers) {
      byPath.set(resolveRealPath(originalPath), stillWrappedServers);
    }
  }
  const hint = restoredAll
    ? 'No backup has them under these names, so edit them by hand.'
    : 'They are not part of this backup. To unwrap them too, run "ctx-visor restore --all".';
  for (const [filePath, servers] of byPath) {
    if (servers.length > 0) {
      io.stdout.write(
        `Still wrapped in ${sanitizeOutput(redactor, filePath)}: ${sanitizeOutput(redactor, servers.join(', '))}. ${hint}\n`,
      );
    }
  }
}

export async function runInitCommand(options: InitCommandOptions): Promise<number> {
  const redactor = new SecretRedactor();
  const safe = (value: string) => sanitizeOutput(redactor, value);

  const agentParsed = parseAgentFilter(options.agents);
  if (!agentParsed.ok) {
    options.io.stderr.write(`[ctx-visor] ${safe(agentParsed.error)}\n`);
    return 2;
  }

  const serverParsed = parseServerFilter(options.servers);
  if (!serverParsed.ok) {
    options.io.stderr.write(`[ctx-visor] ${safe(serverParsed.error)}\n`);
    return 2;
  }

  const serverFilter = serverParsed.filter;
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const visorHome = resolveVisorHome(options.env, options.homeDir);
  const paths = getVisorPaths(visorHome, platform);
  const pinnedVisorHome = options.env.CTX_VISOR_HOME?.trim() ? paths.homeDir : undefined;

  const wrapper = resolveWrapperInvocationSpec(paths, {
    platform,
    nodeExecPath: options.nodeExecPath,
    binEntryPath: options.binEntryPath,
  });

  const inspected = inspectAllAgentConfigs({
    env: options.env,
    homeDir: options.homeDir,
    cwd,
    platform,
    agentFilter: agentParsed.filter,
  });

  const existingConfigs = inspected.filter((item) => item.exists);
  if (existingConfigs.length === 0) {
    if (serverFilter) {
      options.io.stderr.write(
        `[ctx-visor] No MCP server matching --server (${safe(Array.from(serverFilter).join(', '))}) was found because no supported MCP config files exist.\n`,
      );
      return 2;
    }
    options.io.stdout.write(
      'No supported MCP config files were found (checked Codex, Claude Code, Cursor, Claude Desktop).\n' +
        'Tip: run "npx ctx-visor ui --demo" to explore Web Studio immediately.\n',
    );
    return 0;
  }

  const pendingPatches: PendingFilePatch[] = [];
  const matchedRequestedServers = new Set<string>();
  let totalAlreadyWrapped = 0;
  let totalSkipped = 0;
  let totalInvalid = 0;
  let parseErrors = 0;

  options.io.stdout.write('Discovered MCP configuration files:\n');
  for (const cfg of existingConfigs) {
    if (cfg.parseError) {
      parseErrors += 1;
      options.io.stdout.write(
        `  [error] ${safe(cfg.target.label)} (${safe(cfg.target.filePath)}): ${safe(cfg.parseError)}\n`,
      );
      continue;
    }

    if (serverFilter) {
      for (const srv of cfg.servers) {
        if (serverFilter.has(srv.serverName)) {
          matchedRequestedServers.add(srv.serverName);
        }
      }
    }

    const fileRead = readRegularFileOutcome(cfg.target.filePath, {
      followSymlinks: true,
      restrictWithinDir: cfg.target.scope === 'project' ? cwd : undefined,
    });
    if (fileRead.status !== 'ok') {
      parseErrors += 1;
      const reason = fileRead.status === 'error' ? fileRead.message : 'File disappeared before patching.';
      options.io.stdout.write(
        `  [error] ${safe(cfg.target.label)} (${safe(cfg.target.filePath)}): ${safe(reason)}\n`,
      );
      continue;
    }

    const decoded = decodeStrictUtf8(fileRead.bytes);
    if (!decoded.ok) {
      parseErrors += 1;
      options.io.stdout.write(
        `  [error] ${safe(cfg.target.label)} (${safe(cfg.target.filePath)}): Config file contains invalid UTF-8 byte sequences.\n`,
      );
      continue;
    }

    const plan = computeConfigPatchForTarget(cfg.target, decoded.text, wrapper, serverFilter);
    const invalidCount = cfg.servers.filter((s) => s.status === 'invalid').length;

    totalAlreadyWrapped += plan.alreadyWrappedServers.length;
    totalSkipped += plan.skippedServers.length;
    totalInvalid += invalidCount;

    const statusBits: string[] = [];
    if (plan.wrappedServers.length > 0) {
      statusBits.push(`to wrap: ${safe(plan.wrappedServers.join(', '))}`);
    }
    if (plan.alreadyWrappedServers.length > 0) {
      statusBits.push(`already wrapped: ${safe(plan.alreadyWrappedServers.join(', '))}`);
    }
    if (plan.skippedServers.length > 0) {
      statusBits.push(`skipped: ${plan.skippedServers.length}`);
    }
    if (invalidCount > 0) {
      statusBits.push(`invalid: ${invalidCount}`);
    }
    if (statusBits.length === 0) {
      statusBits.push('no stdio MCP servers');
    }

    options.io.stdout.write(
      `  [${plan.changed ? 'patch' : 'ok'}] ${safe(cfg.target.label)} (${safe(cfg.target.filePath)}) — ${statusBits.join(' | ')}\n`,
    );

    if (plan.changed) {
      pendingPatches.push({
        target: cfg.target,
        originalBytes: fileRead.bytes,
        patchedContent: plan.patchedContent,
        wrappedServers: plan.wrappedServers,
      });
    }
  }

  if (serverFilter && matchedRequestedServers.size === 0) {
    options.io.stderr.write(
      `[ctx-visor] No MCP server matching --server (${safe(Array.from(serverFilter).join(', '))}) was found in discovered configs.\n`,
    );
    return 2;
  }

  if (pendingPatches.length === 0) {
    if (!options.dryRun && totalAlreadyWrapped > 0) {
      const shimStatus = inspectLocalShim(paths, platform);
      const shimNeedsRepair =
        !shimStatus.exists ||
        !shimStatus.executable ||
        !shimStatus.targetsExist ||
        (pinnedVisorHome !== undefined && shimStatus.pinnedVisorHome !== pinnedVisorHome);

      if (shimNeedsRepair) {
        if (!options.yes) {
          const confirmFn = options.confirm;
          const isInteractive = Boolean((options.io.stdin ?? process.stdin).isTTY);
          if (!confirmFn && !isInteractive) {
            options.io.stderr.write(
              '[ctx-visor] Local shim needs repair, but terminal is non-interactive. Re-run with "--yes" to refresh the shim.\n',
            );
            return 2;
          }
          const question = `\nRepair local ctx-visor shim at ${safe(paths.shimExecutable)}? [y/N] `;
          const confirmed = confirmFn
            ? await confirmFn(question)
            : await promptInteractiveConfirm(question, options.io);
          if (!confirmed) {
            options.io.stdout.write('Aborted. No files were modified.\n');
            return parseErrors > 0 ? 1 : 0;
          }
        }

        const refreshed = installLocalShim(paths, {
          platform,
          nodeExecPath: options.nodeExecPath,
          binEntryPath: options.binEntryPath,
          pinnedVisorHome,
        });
        options.io.stdout.write(
          `\nAll discovered stdio MCP servers are already wrapped (${totalAlreadyWrapped} wrapped, ${totalSkipped} skipped). Refreshed local shim at ${safe(refreshed.shimPath)}.\n`,
        );
        if (refreshed.ephemeralWarning) {
          options.io.stdout.write(`Warning: ${safe(refreshed.ephemeralWarning)}\n`);
        }
      } else {
        options.io.stdout.write(
          `\nAll discovered stdio MCP servers are already wrapped (${totalAlreadyWrapped} wrapped, ${totalSkipped} skipped). Local shim at ${safe(paths.shimExecutable)} is healthy.\n`,
        );
        if (shimStatus.ephemeralWarning) {
          options.io.stdout.write(`Warning: ${safe(shimStatus.ephemeralWarning)}\n`);
        }
      }
    } else {
      options.io.stdout.write(
        `\nNo unwrapped stdio MCP servers found (${totalAlreadyWrapped} already wrapped, ${totalSkipped} skipped${totalInvalid > 0 ? `, ${totalInvalid} invalid` : ''}).\n`,
      );
    }
    return parseErrors > 0 ? 1 : 0;
  }

  const totalToWrap = pendingPatches.reduce((acc, p) => acc + p.wrappedServers.length, 0);

  if (options.dryRun) {
    const previewWarning = options.binEntryPath
      ? detectEphemeralEntrypointWarning(options.binEntryPath)
      : wrapper.usesDirectNodeOnWin32 && wrapper.prefixArgs[0]
        ? detectEphemeralEntrypointWarning(wrapper.prefixArgs[0])
        : undefined;
    const targetDesc = wrapper.usesDirectNodeOnWin32
      ? `direct Node wrapper (${safe(wrapper.command)})`
      : `fast shim at ${safe(paths.shimExecutable)}`;
    options.io.stdout.write(
      `\nDry run: would configure ${targetDesc} and wrap ${totalToWrap} server(s) across ${pendingPatches.length} config file(s).\n`,
    );
    if (previewWarning) {
      options.io.stdout.write(`Warning: ${safe(previewWarning)}\n`);
    }
    return parseErrors > 0 ? 1 : 0;
  }

  if (!options.yes) {
    const confirmFn = options.confirm;
    const isInteractive = Boolean((options.io.stdin ?? process.stdin).isTTY);

    if (!confirmFn && !isInteractive) {
      options.io.stderr.write(
        '[ctx-visor] Non-interactive terminal detected. Re-run with "--yes" to apply config changes or "--dry-run" to preview.\n',
      );
      return 2;
    }

    const question = `\nWrap ${totalToWrap} MCP server(s) across ${pendingPatches.length} config file(s) with atomic SHA-256 backup? [y/N] `;
    const confirmed = confirmFn
      ? await confirmFn(question)
      : await promptInteractiveConfirm(question, options.io);

    if (!confirmed) {
      options.io.stdout.write('Aborted. No files were modified.\n');
      return 0;
    }
  }

  const shim = installLocalShim(paths, {
    platform,
    nodeExecPath: options.nodeExecPath,
    binEntryPath: options.binEntryPath,
    pinnedVisorHome,
  });

  if (!existsSync(paths.policiesFile)) {
    savePolicyConfigAtomic(createDefaultPolicyConfig(), {
      policiesFile: paths.policiesFile,
      env: options.env,
    });
  }

  const manifest = applyPatchesWithAtomicBackup(paths, pendingPatches, cwd);

  options.io.stdout.write(
    `\nInstalled local shim: ${safe(shim.shimPath)}\n` +
      `Wrapped ${totalToWrap} MCP server(s) across ${manifest.entries.length} config file(s).\n` +
      `Backup snapshot: ${safe(manifest.backupId)}\n` +
      `Rollback anytime: ctx-visor restore --backup ${safe(manifest.backupId)}\n` +
      `Restart your agent, then open Web Studio: ctx-visor ui\n`,
  );
  if (shim.ephemeralWarning) {
    options.io.stdout.write(`Warning: ${safe(shim.ephemeralWarning)}\n`);
  }

  return parseErrors > 0 ? 1 : 0;
}

export async function runRestoreCommand(options: RestoreCommandOptions): Promise<number> {
  const redactor = new SecretRedactor();
  const safe = (value: string) => sanitizeOutput(redactor, value);

  if (options.backupId !== undefined && options.backupId.trim().length === 0) {
    options.io.stderr.write('[ctx-visor] Empty --backup value is not allowed.\n');
    return 2;
  }

  if (options.all && (options.backupId !== undefined || options.list)) {
    options.io.stderr.write(
      '[ctx-visor] --all cannot be combined with --backup or --list.\n',
    );
    return 2;
  }

  const platform = options.platform ?? process.platform;
  const visorHome = resolveVisorHome(options.env, options.homeDir);
  const paths = getVisorPaths(visorHome, platform);

  if (options.list) {
    const snapshots = listBackupSnapshots(paths);
    if (snapshots.length === 0) {
      options.io.stdout.write('No ctx-visor backup snapshots found.\n');
      return 0;
    }
    options.io.stdout.write('Available ctx-visor backup snapshots:\n');
    for (const snap of snapshots) {
      const serverCount = snap.entries.reduce((acc, e) => acc + e.wrappedServers.length, 0);
      options.io.stdout.write(
        `  ${safe(snap.backupId)}  (${safe(snap.createdAt)})  ${snap.entries.length} file(s), ${serverCount} server(s)\n`,
      );
    }
    return 0;
  }

  if (options.all) {
    const results = restoreAllBackupSnapshots(paths, {
      force: options.force,
      dryRun: options.dryRun,
    });
    for (const res of results) {
      renderRestoreSnapshotResult(redactor, res, options.io);
    }
    renderStillWrappedServers(redactor, results, results.every((r) => r.ok), options.io);
    return results.every((r) => r.ok) ? 0 : 1;
  }

  const result = restoreBackupSnapshot(paths, {
    backupId: options.backupId,
    force: options.force,
    dryRun: options.dryRun,
  });

  renderRestoreSnapshotResult(redactor, result, options.io);
  renderStillWrappedServers(redactor, [result], false, options.io);
  return result.ok ? 0 : 1;
}
