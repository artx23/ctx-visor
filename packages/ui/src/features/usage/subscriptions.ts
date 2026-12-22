import type { LocalSubscriptionUsage } from '../../types/studio';

/** The color belongs to the subscription, so it stays when another one is turned off. */
export const SUBSCRIPTIONS: Readonly<
  Record<LocalSubscriptionUsage['source'], { label: string; color: string }>
> = {
  claude: { label: 'Claude', color: 'var(--color-visor-chart-1)' },
  codex: { label: 'OpenAI Codex', color: 'var(--color-visor-chart-2)' },
  antigravity: { label: 'Antigravity', color: 'var(--color-visor-chart-3)' },
};
