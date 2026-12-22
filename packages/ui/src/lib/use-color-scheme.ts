import { useCallback, useEffect, useState } from 'react';

export type ResolvedColorScheme = 'light' | 'dark';

const STORAGE_KEY = 'ctx-visor-color-scheme';
const SYSTEM_DARK_QUERY = '(prefers-color-scheme: dark)';

function readSystemScheme(): ResolvedColorScheme {
  return window.matchMedia(SYSTEM_DARK_QUERY).matches ? 'dark' : 'light';
}

// Keep in sync with public/theme-init.js, which applies the same rule before first paint.
function resolveScheme(): ResolvedColorScheme {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') {
      return stored;
    }
  } catch {
    // Storage is restricted: follow the OS.
  }
  return readSystemScheme();
}

function syncDomColorScheme(scheme: ResolvedColorScheme): void {
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', scheme);
  document.documentElement.dataset.theme = scheme;
}

export function useColorScheme(): {
  resolvedScheme: ResolvedColorScheme;
  toggleColorScheme: () => void;
} {
  const [resolvedScheme, setResolvedScheme] = useState<ResolvedColorScheme>(resolveScheme);

  useEffect(() => {
    syncDomColorScheme(resolvedScheme);
  }, [resolvedScheme]);

  useEffect(() => {
    const systemQuery = window.matchMedia(SYSTEM_DARK_QUERY);
    const refresh = () => setResolvedScheme(resolveScheme());
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY || event.key === null) {
        refresh();
      }
    };
    systemQuery.addEventListener('change', refresh);
    window.addEventListener('storage', onStorage);
    return () => {
      systemQuery.removeEventListener('change', refresh);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const toggleColorScheme = useCallback(() => {
    const next: ResolvedColorScheme = resolvedScheme === 'dark' ? 'light' : 'dark';
    try {
      if (next === readSystemScheme()) {
        // Back in line with the OS, so go back to following it.
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, next);
      }
    } catch {
      // Keep in-memory selection if storage is restricted.
    }
    setResolvedScheme(next);
  }, [resolvedScheme]);

  return { resolvedScheme, toggleColorScheme };
}
