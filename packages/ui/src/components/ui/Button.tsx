import type { ButtonHTMLAttributes, ReactNode, Ref } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  ref?: Ref<HTMLButtonElement>;
  children: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'border-visor-accent/60 bg-visor-accent/15 text-visor-accent hover:bg-visor-accent/25 active:bg-visor-accent/30',
  secondary:
    'border-visor-border bg-visor-elevated text-visor-fg hover:border-visor-border-strong hover:bg-visor-hover',
  ghost:
    'border-transparent bg-transparent text-visor-muted hover:bg-visor-elevated hover:text-visor-fg',
  danger:
    'border-visor-danger/50 bg-visor-danger/15 text-visor-danger hover:bg-visor-danger/25 active:bg-visor-danger/30',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'min-h-6 min-w-6 px-2 py-0.5 text-xs',
  sm: 'min-h-7 min-w-7 px-2.5 py-1 text-xs',
  md: 'min-h-8 min-w-8 px-3.5 py-1.5 text-xs',
};

export function Button({
  variant = 'secondary',
  size = 'sm',
  type = 'button',
  className = '',
  disabled,
  ref,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled}
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded border font-mono font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent disabled:cursor-not-allowed disabled:opacity-45 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`.trim()}
      {...rest}
    >
      {children}
    </button>
  );
}
