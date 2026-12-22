export interface SegmentedControlProps<T extends string> {
  label: string;
  options: ReadonlyArray<{ id: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
}

export function SegmentedControl<T extends string>({
  label,
  options,
  value,
  onChange,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex flex-wrap rounded-md border border-visor-border bg-visor-surface p-0.5"
    >
      {options.map((option) => (
        <button
          key={option.id}
          type="button"
          aria-pressed={value === option.id}
          onClick={() => onChange(option.id)}
          className={`cursor-pointer rounded px-3 py-1 text-ui font-medium transition-colors focus-visible:outline-2 focus-visible:outline-visor-accent ${
            value === option.id
              ? 'bg-visor-elevated text-visor-fg'
              : 'text-visor-muted hover:text-visor-fg'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
