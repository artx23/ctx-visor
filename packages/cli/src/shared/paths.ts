import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface VisorPaths {
  homeDir: string;
  policiesFile: string;
  settingsFile: string;
  stateDbFile: string;
  daemonLockFile: string;
  daemonMetaFile: string;
  backupsDir: string;
  binDir: string;
  shimExecutable: string;
}

export function resolveVisorHome(
  env: NodeJS.ProcessEnv = process.env,
  fallbackHomeDir: string = homedir(),
): string {
  const override = env.CTX_VISOR_HOME?.trim();
  if (override) {
    return resolve(override);
  }
  return join(fallbackHomeDir, '.ctx-visor');
}

export function getVisorPaths(
  homeDir: string = resolveVisorHome(),
  platform: NodeJS.Platform = process.platform,
): VisorPaths {
  const binDir = join(homeDir, 'bin');
  const shimName = platform === 'win32' ? 'ctx-visor.cmd' : 'ctx-visor';

  return {
    homeDir,
    policiesFile: join(homeDir, 'policies.json'),
    settingsFile: join(homeDir, 'settings.json'),
    stateDbFile: join(homeDir, 'state.db'),
    daemonLockFile: join(homeDir, 'daemon.lock'),
    daemonMetaFile: join(homeDir, 'daemon.json'),
    backupsDir: join(homeDir, 'backups'),
    binDir,
    shimExecutable: join(binDir, shimName),
  };
}
