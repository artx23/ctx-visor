export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (nextChecked: boolean) => void;
  label: string;
  showLabel?: boolean;
  disabled?: boolean;
  className?: string;
}

export function Switch({
  checked,
  onCheckedChange,
  label,
  showLabel = false,
  disabled = false,
  className = '',
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={showLabel ? undefined : label}
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (!disabled) {
          onCheckedChange(!checked);
        }
      }}
      className={`group inline-flex min-h-6 min-w-10 items-center gap-2 rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent ${
        disabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
      } ${className}`.trim()}
    >
      <span
        aria-hidden="true"
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
          checked
            ? 'border-visor-accent/60 bg-visor-accent/25'
            : 'border-visor-border-strong bg-visor-bg'
        }`}
      >
        <span
          className={`inline-block size-3.5 rounded-full transition-transform ${
            checked
              ? 'translate-x-4 bg-visor-accent'
              : 'translate-x-0.5 bg-visor-muted'
          }`}
        />
      </span>
      {showLabel && <span className="font-mono text-xs text-visor-fg">{label}</span>}
    </button>
  );
}
