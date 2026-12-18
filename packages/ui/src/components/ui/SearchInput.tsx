import { useId, useRef } from 'react';

export interface SearchInputProps {
  value: string;
  onChange: (nextValue: string) => void;
  label: string;
  placeholder?: string;
  className?: string;
}

export function SearchInput({
  value,
  onChange,
  label,
  placeholder,
  className = '',
}: SearchInputProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div className={`relative inline-flex items-center ${className}`.trim()}>
      <label htmlFor={inputId} className="visually-hidden">
        {label}
      </label>
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        fill="none"
        className="pointer-events-none absolute left-2.5 size-3.5 text-visor-subtle"
      >
        <circle cx="8.5" cy="8.5" r="5.5" stroke="currentColor" strokeWidth="1.6" />
        <path d="M13 13l4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <input
        ref={inputRef}
        id={inputId}
        type="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="min-h-8 w-full rounded border border-visor-border bg-visor-bg py-1 pr-7 pl-8 font-mono text-xs text-visor-fg placeholder:text-visor-subtle focus-visible:border-visor-accent focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-visor-accent"
      />
      {value.length > 0 && (
        <button
          type="button"
          aria-label={`Clear ${label.toLowerCase()}`}
          onClick={() => {
            onChange('');
            inputRef.current?.focus();
          }}
          className="absolute right-1.5 inline-flex size-5 cursor-pointer items-center justify-center rounded text-visor-muted hover:bg-visor-elevated hover:text-visor-fg focus-visible:outline-2 focus-visible:outline-visor-accent"
        >
          ×
        </button>
      )}
    </div>
  );
}
