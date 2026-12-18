import { Badge } from './components/ui/Badge';

export function App() {
  return (
    <div className="min-h-screen bg-visor-bg text-visor-fg">
      <header className="border-b border-visor-border bg-visor-surface px-6 py-3.5">
        <div className="mx-auto flex max-w-7xl items-center justify-between">
          <div className="flex items-center gap-3">
            <span className="font-mono text-sm font-semibold tracking-tight text-visor-fg">
              ctx-visor
            </span>
            <Badge tone="accent">127.0.0.1:4820</Badge>
            <Badge tone="neutral">Studio Shell (v0.1-dev)</Badge>
          </div>
          <span className="font-mono text-xs text-visor-muted">hex-wave-ai studio</span>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-6 py-10">
        <div className="rounded-lg border border-visor-border bg-visor-surface p-6">
          <h1 className="text-lg font-semibold">Local Context Firewall &amp; Token X-Ray</h1>
          <p className="mt-2 text-sm text-visor-muted">
            Web Studio shell initialized. Connect wrapped MCP servers via{' '}
            <code className="rounded bg-visor-elevated px-1.5 py-0.5 font-mono text-xs text-visor-accent">
              npx ctx-visor init
            </code>{' '}
            or launch{' '}
            <code className="rounded bg-visor-elevated px-1.5 py-0.5 font-mono text-xs text-visor-accent">
              npx ctx-visor ui --demo
            </code>
            .
          </p>
        </div>
      </main>
    </div>
  );
}
