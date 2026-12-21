import { accessSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { VisorPaths } from '../shared/paths.js';
import { isValidWrapCommand, isValidWrapServerName } from '../shared/wrap-validation.js';
import { writeFileAtomic } from './atomic-fs.js';

const UNSAFE_WIN32_CMD_PATH_REGEX = /[\r\n"%&|<>^!]/;
const NPX_CTX_VISOR_PKG_REGEX = /^ctx-visor(?:@[A-Za-z0-9._+-]+)?$/i;

export interface WrapperInvocationSpec {
  command: string;
  prefixArgs: string[];
  /** On POSIX, a local shim file is written; on Windows, Node launches dist/bin.js directly without cmd.exe. */
  usesDirectNodeOnWin32: boolean;
}

export interface ShimInspection {
  exists: boolean;
  executable: boolean;
  shimPath: string;
  nodePath?: string;
  binEntryPath?: string;
  pinnedVisorHome?: string;
  targetsExist: boolean;
  ephemeralWarning?: string;
  error?: string;
}

function escapePosixSingleQuoted(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error('Shim path contains unsupported control characters.');
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function resolveBuiltBinScript(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(currentDir, 'bin.js'),
    resolve(currentDir, '../bin.js'),
    resolve(currentDir, '../../dist/bin.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error('Built ctx-visor CLI entrypoint (dist/bin.js) not found. Run "pnpm build" first.');
}

export function buildPosixShimContent(
  nodePath: string,
  binEntryPath: string,
  pinnedVisorHome?: string,
): string {
  const lines = ['#!/bin/sh'];
  if (pinnedVisorHome) {
    lines.push(
      `if [ -z "$CTX_VISOR_HOME" ]; then export CTX_VISOR_HOME=${escapePosixSingleQuoted(pinnedVisorHome)}; fi`,
    );
  }
  lines.push(
    `NODE_BIN=${escapePosixSingleQuoted(nodePath)}`,
    'if [ ! -x "$NODE_BIN" ]; then NODE_BIN="$(command -v node 2>/dev/null || echo node)"; fi',
    `exec "$NODE_BIN" ${escapePosixSingleQuoted(binEntryPath)} "$@"`,
    '',
  );
  return lines.join('\n');
}

export function buildWin32ShimContent(
  nodePath: string,
  binEntryPath: string,
  pinnedVisorHome?: string,
): string {
  if (
    UNSAFE_WIN32_CMD_PATH_REGEX.test(nodePath) ||
    UNSAFE_WIN32_CMD_PATH_REGEX.test(binEntryPath) ||
    (pinnedVisorHome !== undefined && UNSAFE_WIN32_CMD_PATH_REGEX.test(pinnedVisorHome))
  ) {
    throw new Error('Windows shim path contains unsafe shell metacharacters.');
  }
  const envLine = pinnedVisorHome
    ? `IF "%CTX_VISOR_HOME%"=="" SET "CTX_VISOR_HOME=${pinnedVisorHome}"\r\n`
    : '';
  return `@ECHO off\r\n${envLine}"${nodePath}" "${binEntryPath}" %*\r\n`;
}

export function detectEphemeralEntrypointWarning(binEntryPath: string): string | undefined {
  const normalized = binEntryPath.replace(/\\/g, '/').toLowerCase();
  if (normalized.includes('/_npx/') || normalized.includes('/.npm/_npx/')) {
    return 'ctx-visor is running from a temporary npx cache path; install globally ("npm i -g ctx-visor") for permanent shim stability.';
  }
  return undefined;
}

export function resolveWrapperInvocationSpec(
  paths: VisorPaths,
  options: {
    platform?: NodeJS.Platform;
    nodeExecPath?: string;
    binEntryPath?: string;
  } = {},
): WrapperInvocationSpec {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    const nodePath = resolve(options.nodeExecPath ?? process.execPath);
    const binEntryPath = resolve(options.binEntryPath ?? resolveBuiltBinScript());
    return {
      command: nodePath,
      prefixArgs: [binEntryPath],
      usesDirectNodeOnWin32: true,
    };
  }

  return {
    command: paths.shimExecutable,
    prefixArgs: [],
    usesDirectNodeOnWin32: false,
  };
}

export function installLocalShim(
  paths: VisorPaths,
  options: {
    platform?: NodeJS.Platform;
    nodeExecPath?: string;
    binEntryPath?: string;
    pinnedVisorHome?: string;
  } = {},
): {
  shimPath: string;
  nodePath: string;
  binEntryPath: string;
  invocation: WrapperInvocationSpec;
  ephemeralWarning?: string;
} {
  const platform = options.platform ?? process.platform;
  const nodePath = resolve(options.nodeExecPath ?? process.execPath);
  const binEntryPath = resolve(options.binEntryPath ?? resolveBuiltBinScript());

  const content =
    platform === 'win32'
      ? buildWin32ShimContent(nodePath, binEntryPath, options.pinnedVisorHome)
      : buildPosixShimContent(nodePath, binEntryPath, options.pinnedVisorHome);

  writeFileAtomic(paths.shimExecutable, content, {
    mode: platform === 'win32' ? 0o644 : 0o755,
    dirMode: 0o700,
    followSymlinks: false,
  });

  const invocation = resolveWrapperInvocationSpec(paths, {
    platform,
    nodeExecPath: nodePath,
    binEntryPath,
  });

  return {
    shimPath: paths.shimExecutable,
    nodePath,
    binEntryPath,
    invocation,
    ephemeralWarning: detectEphemeralEntrypointWarning(binEntryPath),
  };
}

function unescapePosixSingleQuoted(token: string): string {
  return token.replace(/'\\''/g, "'");
}

function extractFirstSingleQuotedToken(line: string): string | undefined {
  const match = /'((?:[^']|'\\'')*)'/.exec(line);
  return match?.[1] !== undefined ? unescapePosixSingleQuoted(match[1]) : undefined;
}

export function parseShimTargets(
  content: string,
  platform: NodeJS.Platform = process.platform,
): { nodePath?: string; binEntryPath?: string; pinnedVisorHome?: string } {
  if (platform === 'win32') {
    const envMatch = /SET "CTX_VISOR_HOME=([^"\r\n]+)"/i.exec(content);
    const match = /^"([^"\r\n]+)"\s+"([^"\r\n]+)"\s+%\*/m.exec(content);
    if (!match) {
      return {};
    }
    return {
      nodePath: match[1],
      binEntryPath: match[2],
      pinnedVisorHome: envMatch?.[1],
    };
  }

  const lines = content.split(/\r?\n/).map((line) => line.trim());
  let nodePath: string | undefined;
  let binEntryPath: string | undefined;
  let pinnedVisorHome: string | undefined;

  for (const line of lines) {
    if (line.includes('CTX_VISOR_HOME=')) {
      const idx = line.indexOf('CTX_VISOR_HOME=');
      pinnedVisorHome = extractFirstSingleQuotedToken(line.slice(idx));
    } else if (line.startsWith('NODE_BIN=')) {
      nodePath = extractFirstSingleQuotedToken(line);
    } else if (line.startsWith('exec ')) {
      const tokens: string[] = [];
      const regex = /'((?:[^']|'\\'')*)'/g;
      for (const match of line.matchAll(regex)) {
        if (match[1] !== undefined) {
          tokens.push(unescapePosixSingleQuoted(match[1]));
        }
      }
      if (nodePath) {
        binEntryPath = tokens[0];
      } else {
        nodePath = tokens[0];
        binEntryPath = tokens[1];
      }
    }
  }

  return { nodePath, binEntryPath, pinnedVisorHome };
}

export function inspectLocalShim(
  paths: VisorPaths,
  platform: NodeJS.Platform = process.platform,
): ShimInspection {
  const shimPath = paths.shimExecutable;
  if (!existsSync(shimPath)) {
    return {
      exists: false,
      executable: false,
      shimPath,
      targetsExist: false,
      error: 'Local ctx-visor shim has not been installed yet. Run "ctx-visor init".',
    };
  }

  let executable = true;
  if (platform !== 'win32') {
    try {
      accessSync(shimPath, fsConstants.X_OK);
    } catch {
      executable = false;
    }
  }

  try {
    const content = readFileSync(shimPath, 'utf8');
    const { nodePath, binEntryPath, pinnedVisorHome } = parseShimTargets(content, platform);
    const targetsExist = Boolean(
      nodePath && binEntryPath && existsSync(nodePath) && existsSync(binEntryPath),
    );
    return {
      exists: true,
      executable,
      shimPath,
      nodePath,
      binEntryPath,
      pinnedVisorHome,
      targetsExist,
      ephemeralWarning: binEntryPath ? detectEphemeralEntrypointWarning(binEntryPath) : undefined,
      error: !executable
        ? 'Local shim is not executable.'
        : !targetsExist
          ? 'Local shim points to a missing Node or ctx-visor entrypoint. Re-run "ctx-visor init".'
          : undefined,
    };
  } catch (err: unknown) {
    return {
      exists: true,
      executable,
      shimPath,
      targetsExist: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseWrapSubArgs(wrapTail: readonly string[]): {
  valid: boolean;
  serverName?: string;
  targetCommand?: string;
  targetArgs?: string[];
} {
  let serverName: string | undefined;
  let dashIdx = -1;

  for (let i = 0; i < wrapTail.length; i += 1) {
    const token = wrapTail[i];
    if (token === '--') {
      dashIdx = i;
      break;
    }
    if (token === '--server' || token === '-s') {
      const nextVal = wrapTail[i + 1];
      if (!nextVal || !isValidWrapServerName(nextVal)) {
        return { valid: false };
      }
      serverName = nextVal;
      i += 1;
    } else if (token?.startsWith('--server=')) {
      const nextVal = token.slice('--server='.length);
      if (!isValidWrapServerName(nextVal)) {
        return { valid: false };
      }
      serverName = nextVal;
    } else {
      return { valid: false };
    }
  }

  if (dashIdx < 0) {
    return { valid: false };
  }

  const targetCommand = wrapTail[dashIdx + 1];
  if (!targetCommand || !isValidWrapCommand(targetCommand)) {
    return { valid: false };
  }

  return {
    valid: true,
    serverName,
    targetCommand,
    targetArgs: wrapTail.slice(dashIdx + 2),
  };
}

function isLikelyCtxVisorScriptPath(scriptArg: string): boolean {
  const norm = scriptArg.replace(/\\/g, '/').toLowerCase();
  if (NPX_CTX_VISOR_PKG_REGEX.test(norm)) {
    return true;
  }
  return (
    norm.includes('ctx-visor') &&
    (norm.endsWith('/bin.js') || norm.endsWith('/ctx-visor') || norm.endsWith('/ctx-visor.js'))
  );
}

export function isWrappedByCtxVisor(
  command: string,
  args: readonly string[] = [],
): {
  wrapped: boolean;
  valid: boolean;
  targetCommand?: string;
  targetArgs?: string[];
  serverName?: string;
} {
  const cleanBase = basename(command.replace(/\\/g, '/')).toLowerCase();
  const isDirectCtxVisor =
    cleanBase === 'ctx-visor' ||
    cleanBase === 'ctx-visor.cmd' ||
    cleanBase === 'ctx-visor.exe' ||
    cleanBase === 'ctx-visor.bat';

  if (isDirectCtxVisor && args[0] === 'wrap') {
    const parsed = parseWrapSubArgs(args.slice(1));
    return {
      wrapped: true,
      valid: parsed.valid,
      targetCommand: parsed.targetCommand,
      targetArgs: parsed.targetArgs,
      serverName: parsed.serverName,
    };
  }

  // Direct Node execution: node /path/to/ctx-visor/.../bin.js wrap --server <name> -- <cmd>
  const isNodeExec = cleanBase === 'node' || cleanBase === 'node.exe';
  if (isNodeExec && args.length >= 2 && args[1] === 'wrap' && isLikelyCtxVisorScriptPath(args[0]!)) {
    const parsed = parseWrapSubArgs(args.slice(2));
    return {
      wrapped: true,
      valid: parsed.valid,
      targetCommand: parsed.targetCommand,
      targetArgs: parsed.targetArgs,
      serverName: parsed.serverName,
    };
  }

  // npx / pnpm / bunx invocation: npx [-y] ctx-visor[@version] wrap ... -- <cmd>
  const isPkgRunner =
    cleanBase === 'npx' ||
    cleanBase === 'npx.cmd' ||
    cleanBase === 'pnpm' ||
    cleanBase === 'pnpm.cmd' ||
    cleanBase === 'pnpx' ||
    cleanBase === 'bunx';
  if (isPkgRunner) {
    for (let i = 0; i < args.length - 1; i += 1) {
      const token = args[i]!;
      if (NPX_CTX_VISOR_PKG_REGEX.test(token) && args[i + 1] === 'wrap') {
        const parsed = parseWrapSubArgs(args.slice(i + 2));
        return {
          wrapped: true,
          valid: parsed.valid,
          targetCommand: parsed.targetCommand,
          targetArgs: parsed.targetArgs,
          serverName: parsed.serverName,
        };
      }
    }
  }

  return { wrapped: false, valid: false };
}

export function buildWrappedServerInvocation(
  wrapper: WrapperInvocationSpec,
  serverName: string,
  originalCommand: string,
  originalArgs: readonly string[] = [],
): { command: string; args: string[] } {
  return {
    command: wrapper.command,
    args: [
      ...wrapper.prefixArgs,
      'wrap',
      '--server',
      serverName,
      '--',
      originalCommand,
      ...originalArgs,
    ],
  };
}
