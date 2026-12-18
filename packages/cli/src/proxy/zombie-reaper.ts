import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { getErrnoCode } from '../shared/errors.js';
import { resolveSpawnTarget } from './win32-command.js';

export type PipedChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export interface ChildExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  spawnError?: Error;
}

export interface ManagedChildOptions {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  graceMs?: number;
  killTimeoutMs?: number;
  attachProcessSignals?: boolean;
  platform?: NodeJS.Platform;
}

export interface TerminateOptions {
  graceMs?: number;
  killTimeoutMs?: number;
}

const DEFAULT_EOF_GRACE_MS = 250;
const DEFAULT_KILL_TIMEOUT_MS = 1_500;
const GROUP_CLEANUP_GRACE_MS = 60;

function waitReferenced(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    },
  };
}

function isPosixProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error: unknown) {
    return getErrnoCode(error) === 'EPERM';
  }
}

export class ManagedMcpChild {
  public readonly child: PipedChildProcess;
  public readonly exitPromise: Promise<ChildExitInfo>;
  public readonly closePromise: Promise<ChildExitInfo>;

  private readonly defaultGraceMs: number;
  private readonly defaultKillTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly usePosixProcessGroup: boolean;
  private readonly initialPid: number | undefined;

  private exited = false;
  private exitInfo: ChildExitInfo = { code: null, signal: null };
  private reapingPromise: Promise<ChildExitInfo> | undefined;
  private groupCleanupPromise: Promise<void> | undefined;
  private detachSignalHandlers: (() => void) | undefined;

  public constructor(options: ManagedChildOptions) {
    this.platform = options.platform ?? process.platform;
    this.usePosixProcessGroup = this.platform !== 'win32';
    this.defaultGraceMs = options.graceMs ?? DEFAULT_EOF_GRACE_MS;
    this.defaultKillTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;

    const resolvedTarget = resolveSpawnTarget(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      platform: this.platform,
    });

    this.child = spawn(resolvedTarget.command, resolvedTarget.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: this.usePosixProcessGroup,
      shell: resolvedTarget.shell,
      windowsVerbatimArguments: resolvedTarget.windowsVerbatimArguments,
      windowsHide: true,
    });
    this.initialPid = this.child.pid;

    this.child.stdin.on('error', () => {});

    this.exitPromise = new Promise<ChildExitInfo>((resolve) => {
      let settled = false;
      const finish = (info: ChildExitInfo) => {
        if (settled) {
          return;
        }
        settled = true;
        this.exited = true;
        this.exitInfo = info;
        this.detachSignalHandlers?.();
        this.detachSignalHandlers = undefined;
        resolve(info);
      };

      this.child.once('exit', (code, signal) => {
        finish({ code, signal });
      });

      this.child.once('error', (err) => {
        finish({ code: 1, signal: null, spawnError: err });
      });
    });

    this.closePromise = new Promise<ChildExitInfo>((resolve) => {
      let settled = false;
      const finishClose = async (info: ChildExitInfo) => {
        if (settled) {
          return;
        }
        settled = true;
        await this.ensurePosixGroupReaped();
        resolve(info);
      };

      this.child.once('close', (code, signal) => {
        void finishClose({
          code: code ?? this.exitInfo.code,
          signal: signal ?? this.exitInfo.signal,
          spawnError: this.exitInfo.spawnError,
        });
      });

      this.child.once('error', (err) => {
        void finishClose({ code: 1, signal: null, spawnError: err });
      });
    });

    // When the leader exits on POSIX, terminate any surviving background workers in its
    // process group so inherited pipe descriptors close naturally without dropping output.
    void this.exitPromise.then(() => {
      void this.ensurePosixGroupReaped();
    });

    if (options.attachProcessSignals !== false) {
      this.registerSignalHandlers();
    }
  }

  public get pid(): number | undefined {
    return this.initialPid;
  }

  public get hasExited(): boolean {
    return this.exited;
  }

  public terminate(options?: TerminateOptions): Promise<ChildExitInfo> {
    if (this.reapingPromise) {
      return this.reapingPromise;
    }
    this.reapingPromise = this.performTermination(options);
    return this.reapingPromise;
  }

  public killImmediate(): void {
    const pid = this.initialPid;
    if (!pid) {
      return;
    }
    if (this.usePosixProcessGroup) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Group already exited
      }
      return;
    }
    if (!this.exited) {
      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.on('error', () => {
          this.child.kill('SIGKILL');
        });
        killer.unref();
      } catch {
        this.child.kill('SIGKILL');
      }
    }
  }

  private async performTermination(options?: TerminateOptions): Promise<ChildExitInfo> {
    const graceMs = options?.graceMs ?? this.defaultGraceMs;
    const killTimeoutMs = options?.killTimeoutMs ?? this.defaultKillTimeoutMs;

    if (!this.exited) {
      this.child.stdin.end();
      if (!(await this.waitForLeaderExitWithin(graceMs))) {
        await this.forceTerminateTree(killTimeoutMs);
      }
    }

    await this.ensurePosixGroupReaped();
    this.child.stdin.destroy();

    const drainTimer = waitReferenced(100);
    const closedNaturally = await Promise.race([
      this.closePromise.then(() => true),
      drainTimer.promise.then(() => false),
    ]);
    drainTimer.cancel();

    if (!closedNaturally) {
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      await this.closePromise;
    }

    return this.exitInfo;
  }

  private async forceTerminateTree(killTimeoutMs: number): Promise<void> {
    const pid = this.initialPid;
    if (!pid) {
      return;
    }

    if (this.platform === 'win32') {
      if (!this.exited) {
        await this.runWindowsTaskkillTree(pid, killTimeoutMs);
      }
      if (!this.exited) {
        this.child.kill('SIGKILL');
        await this.waitForLeaderExitWithin(killTimeoutMs);
      }
      return;
    }

    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      return;
    }
    if (await this.waitForGroupExitWithin(pid, killTimeoutMs)) {
      return;
    }
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      return;
    }
    await this.waitForGroupExitWithin(pid, 250);
  }

  private ensurePosixGroupReaped(): Promise<void> {
    if (!this.usePosixProcessGroup) {
      return Promise.resolve();
    }
    if (this.groupCleanupPromise) {
      return this.groupCleanupPromise;
    }
    this.groupCleanupPromise = this.reapRemainingPosixGroupMembers();
    return this.groupCleanupPromise;
  }

  private async reapRemainingPosixGroupMembers(): Promise<void> {
    const pgid = this.initialPid;
    if (!pgid || !isPosixProcessGroupAlive(pgid)) {
      return;
    }

    try {
      process.kill(-pgid, 'SIGTERM');
    } catch {
      return;
    }

    if (await this.waitForGroupExitWithin(pgid, GROUP_CLEANUP_GRACE_MS)) {
      return;
    }

    try {
      process.kill(-pgid, 'SIGKILL');
    } catch {
      return;
    }

    await this.waitForGroupExitWithin(pgid, GROUP_CLEANUP_GRACE_MS);
  }

  private runWindowsTaskkillTree(pid: number, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const timer = waitReferenced(Math.max(100, timeoutMs));

      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        timer.cancel();
        resolve();
      };

      void timer.promise.then(finish);

      try {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        killer.once('error', finish);
        killer.once('close', finish);
      } catch {
        finish();
      }
    });
  }

  private async waitForLeaderExitWithin(timeoutMs: number): Promise<boolean> {
    if (this.exited || timeoutMs <= 0) {
      return this.exited;
    }

    const timer = waitReferenced(timeoutMs);
    try {
      const winner = await Promise.race([
        this.exitPromise.then(() => 'exited' as const),
        timer.promise.then(() => 'timeout' as const),
      ]);
      return winner === 'exited';
    } finally {
      timer.cancel();
    }
  }

  private async waitForGroupExitWithin(pgid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
      if (this.exited && !isPosixProcessGroupAlive(pgid)) {
        return true;
      }
      const step = waitReferenced(15);
      await step.promise;
    }
    return this.exited && !isPosixProcessGroupAlive(pgid);
  }

  private registerSignalHandlers(): void {
    const onSignal = () => {
      void this.terminate({ graceMs: 50, killTimeoutMs: 500 });
    };
    const onProcessExit = () => {
      this.killImmediate();
    };

    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    if (this.platform !== 'win32') {
      process.on('SIGHUP', onSignal);
    }
    process.once('exit', onProcessExit);

    this.detachSignalHandlers = () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      if (this.platform !== 'win32') {
        process.off('SIGHUP', onSignal);
      }
      process.off('exit', onProcessExit);
    };
  }
}
