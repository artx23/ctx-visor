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
    'border-visor-accent-fill/60 bg-visor-accent-fill/15 text-visor-accent hover:bg-visor-accent-fill/25 active:bg-visor-accent-fill/30',
  secondary:
    'border-visor-border bg-visor-elevated text-visor-fg hover:border-visor-border-strong hover:bg-visor-hover',
  ghost:
    'border-transparent bg-transparent text-visor-muted hover:bg-visor-elevated hover:text-visor-fg',
  danger:
    'border-visor-danger-fill/50 bg-visor-danger-fill/15 text-visor-danger hover:bg-visor-danger-fill/25 active:bg-visor-danger-fill/30',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: 'min-h-7 min-w-7 px-2.5 py-0.5 text-ui',
  sm: 'min-h-8 min-w-8 px-3 py-1 text-ui',
  md: 'min-h-9 min-w-9 px-4 py-1.5 text-sm',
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
      className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md border font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent disabled:cursor-not-allowed disabled:opacity-45 [&>svg]:size-4 [&>svg]:shrink-0 ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`.trim()}
      {...rest}
    >
      {children}
    </button>
  );
}
