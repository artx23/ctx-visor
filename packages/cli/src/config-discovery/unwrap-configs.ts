import { formatTomlBasicString, formatTomlStringArray } from './codex-toml.js';
import { inspectConfigContent } from './discovery.js';
import type { AgentConfigTarget, DiscoveredServerEntry, TextSpan } from './types.js';

export type ConfigUnwrapResult =
  | {
      ok: true;
      content: string;
      unwrappedServers: string[];
    }
  | { ok: false; reason: string };

function serverKey(server: DiscoveredServerEntry): string {
  return JSON.stringify([server.containerPath ?? null, server.serverName]);
}

function describeServer(server: DiscoveredServerEntry): string {
  return server.containerPath
    ? `${server.serverName} (${server.containerPath})`
    : server.serverName;
}

function hasSameInvocation(
  server: DiscoveredServerEntry,
  command: string,
  args: readonly string[],
): boolean {
  return (
    server.command === command &&
    server.args?.length === args.length &&
    args.every((arg, index) => server.args?.[index] === arg)
  );
}

export function listWrappedServers(
  target: Pick<AgentConfigTarget, 'agent' | 'format' | 'scope'>,
  content: string,
): string[] {
  return inspectConfigContent(target, content)
    .servers.filter((server) => server.status === 'wrapped')
    .map(describeServer);
}

/**
 * Takes the ctx-visor wrapper off the servers that `init` wrapped and leaves every other byte
 * of `liveContent` alone. The command and arguments come from the live wrapper call, so edits
 * made to them after `init` survive; the backup only tells which servers to look at and how
 * their values were formatted.
 */
export function unwrapConfigServers(
  target: Pick<AgentConfigTarget, 'agent' | 'format' | 'scope'>,
  liveContent: string,
  backupContent: string,
  wrappedServerNames: readonly string[],
): ConfigUnwrapResult {
  const backup = inspectConfigContent(target, backupContent);
  if (backup.parseError) {
    return { ok: false, reason: `The backup cannot be parsed (${backup.parseError.replace(/\.$/, '')})` };
  }
  const live = inspectConfigContent(target, liveContent);
  if (live.parseError) {
    return { ok: false, reason: `The config cannot be parsed (${live.parseError.replace(/\.$/, '')})` };
  }

  const names = new Set(wrappedServerNames);
  const liveLineBreak = /\r\n|\n|\r/.exec(liveContent)?.[0] ?? '\n';
  const liveByKey = new Map(live.servers.map((server) => [serverKey(server), server]));
  const edits: Array<TextSpan & { replacement: string }> = [];
  const unwrapped: Array<{ server: DiscoveredServerEntry; command: string; args: string[] }> = [];
  const unreadable: string[] = [];

  for (const original of backup.servers) {
    // Servers that were already wrapped at `init` time belong to an earlier backup.
    if (original.status !== 'unwrapped' || !names.has(original.serverName)) {
      continue;
    }
    const server = liveByKey.get(serverKey(original));
    if (server?.status === 'invalid') {
      unreadable.push(describeServer(server));
      continue;
    }
    if (server?.status !== 'wrapped' || !server.spans?.args || !server.wrappedTargetCommand) {
      continue;
    }

    const command = server.wrappedTargetCommand;
    const args = server.wrappedTargetArgs ?? [];
    const { spans } = server;
    // Changing line breaks inside a multi-line TOML string would change its value.
    const canReuseText =
      hasSameInvocation(original, command, args) &&
      ![command, ...args].some((value) => /[\r\n]/.test(value));
    const originalText = (span: TextSpan | undefined): string | undefined =>
      span && canReuseText
        ? backupContent.slice(span.start, span.end).replace(/\r\n|\n|\r/g, liveLineBreak)
        : undefined;

    edits.push({
      ...spans.command,
      replacement:
        originalText(original.spans?.command) ??
        (target.format === 'toml' ? formatTomlBasicString(command) : JSON.stringify(command)),
    });
    if (args.length === 0 && !original.spans?.args && spans.argsProperty) {
      edits.push({ ...spans.argsProperty, replacement: '' });
    } else {
      edits.push({
        ...server.spans.args,
        replacement:
          originalText(original.spans?.args) ??
          (target.format === 'toml' ? formatTomlStringArray(args) : JSON.stringify(args)),
      });
    }
    unwrapped.push({ server, command, args });
  }

  if (unreadable.length > 0) {
    return {
      ok: false,
      reason: `The entry of ${unreadable.join(', ')} is not valid, so its wrapper cannot be removed`,
    };
  }

  let content = liveContent;
  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  for (const edit of edits) {
    content = content.slice(0, edit.start) + edit.replacement + content.slice(edit.end);
  }

  const after = inspectConfigContent(target, content);
  const afterByKey = new Map(after.servers.map((server) => [serverKey(server), server]));
  for (const { server, command, args } of unwrapped) {
    const result = afterByKey.get(serverKey(server));
    if (after.parseError || !result || !hasSameInvocation(result, command, args)) {
      return {
        ok: false,
        reason: `Removing the wrapper of ${describeServer(server)} did not give a valid config`,
      };
    }
  }

  return {
    ok: true,
    content,
    unwrappedServers: unwrapped.map(({ server }) => describeServer(server)),
  };
}
