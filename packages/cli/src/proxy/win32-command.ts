import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';

export interface ResolvedSpawnTarget {
  command: string;
  args: string[];
  shell: boolean;
  windowsVerbatimArguments: boolean;
}

const NPM_CMD_NODE_SCRIPT_REGEX = /"%~dp0\\([^"\r\n]+\.(?:c?m?js))"/i;

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findCaseInsensitiveFileInDir(targetFilePath: string): string | undefined {
  const dir = dirname(targetFilePath);
  const wantedLower = basename(targetFilePath).toLowerCase();
  try {
    for (const entry of readdirSync(dir)) {
      if (entry.toLowerCase() === wantedLower) {
        const matched = join(dir, entry);
        if (isRegularFile(matched)) {
          return matched;
        }
      }
    }
  } catch {
    // Directory does not exist or is unreadable.
  }
  return undefined;
}

function findWin32Executable(
  command: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const pathEnv = env.PATH ?? env.Path ?? '';
  const pathExtRaw = env.PATHEXT ?? env.Pathext ?? '.COM;.EXE;.BAT;.CMD';
  const extensions = pathExtRaw
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean);

  const hasPathSeparator = command.includes('\\') || command.includes('/');
  const pathSeparator = pathEnv.includes(';') ? ';' : delimiter;
  const searchDirs = hasPathSeparator
    ? [cwd ?? process.cwd()]
    : [cwd ?? process.cwd(), ...pathEnv.split(pathSeparator).filter(Boolean)];

  const hasExplicitExt = extname(command).length > 0;
  const rawSuffixes = hasExplicitExt ? ['', ...extensions] : extensions;
  const candidateSuffixes: string[] = [];
  for (const suffix of rawSuffixes) {
    if (!candidateSuffixes.includes(suffix)) {
      candidateSuffixes.push(suffix);
    }
    const lower = suffix.toLowerCase();
    if (!candidateSuffixes.includes(lower)) {
      candidateSuffixes.push(lower);
    }
  }

  for (const dir of searchDirs) {
    const base = isAbsolute(command) ? command : resolve(dir, command);
    for (const suffix of candidateSuffixes) {
      const candidate = `${base}${suffix}`;
      if (existsSync(candidate) && isRegularFile(candidate)) {
        return candidate;
      }
      const ciMatch = findCaseInsensitiveFileInDir(candidate);
      if (ciMatch) {
        return ciMatch;
      }
    }
  }

  return undefined;
}

function tryUnwrapNpmCmdShim(cmdFilePath: string): string | undefined {
  try {
    const content = readFileSync(cmdFilePath, 'utf8');
    const match = NPM_CMD_NODE_SCRIPT_REGEX.exec(content);
    if (!match?.[1]) {
      return undefined;
    }
    const normalizedRelative = match[1].replace(/\\/g, '/');
    const scriptPath = resolve(dirname(cmdFilePath), normalizedRelative);
    return isRegularFile(scriptPath) ? scriptPath : undefined;
  } catch {
    return undefined;
  }
}

function quoteCmdArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&()<>^|%]/.test(arg)) {
    return arg;
  }
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`.replace(/([()%!^"<>&|])/g, '^$1');
}

export function resolveSpawnTarget(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): ResolvedSpawnTarget {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return {
      command,
      args: [...args],
      shell: false,
      windowsVerbatimArguments: false,
    };
  }

  const env = options.env ?? process.env;
  const resolved = findWin32Executable(command, options.cwd, env) ?? command;
  const lowerExt = extname(resolved).toLowerCase();

  if (lowerExt === '.cmd' || lowerExt === '.bat') {
    const nodeScript = tryUnwrapNpmCmdShim(resolved);
    if (nodeScript) {
      return {
        command: process.execPath,
        args: [nodeScript, ...args],
        shell: false,
        windowsVerbatimArguments: false,
      };
    }

    const comSpec =
      env.ComSpec ?? env.COMSPEC ?? join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    const cmdLine = [quoteCmdArg(resolved), ...args.map(quoteCmdArg)].join(' ');
    return {
      command: comSpec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }

  return {
    command: resolved,
    args: [...args],
    shell: false,
    windowsVerbatimArguments: false,
  };
}
