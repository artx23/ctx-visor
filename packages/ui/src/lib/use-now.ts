import { useEffect, useReducer } from 'react';

const REFRESH_INTERVAL_MS = 30_000;

/** The current time. Renders the component again every 30 seconds, so what it shows stays true. */
export function useNow(): number {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, []);
  return Date.now();
}
