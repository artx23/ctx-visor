import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from './Button';

export interface ErrorBoundaryProps {
  fallbackTitle?: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public override state: ErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  public static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  public override componentDidCatch(_error: unknown, _info: ErrorInfo): void {
    // Error details are rendered inline inside the boundary card.
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, message: '' });
  };

  public override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="flex flex-col items-start gap-2.5 rounded-lg border border-visor-danger/45 bg-visor-danger/10 p-4"
        >
          <h3 className="font-mono text-xs font-semibold text-visor-danger uppercase">
            {this.props.fallbackTitle ?? 'Panel failed to render'}
          </h3>
          <p className="font-mono text-xs text-visor-muted">{this.state.message}</p>
          <Button variant="secondary" size="sm" onClick={this.handleReset}>
            Retry Panel
          </Button>
        </div>
      );
    }

    return this.props.children;
  }
}
