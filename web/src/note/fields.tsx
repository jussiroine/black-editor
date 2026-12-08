import { useEffect, useState, type ReactNode } from 'react';

/**
 * A text input bound to a front-matter value. The YAML gets the trimmed text, while the input
 * keeps what was typed (so a trailing space survives until the next word); an outside change
 * (the YAML tab, a picked image) replaces the input.
 */
export function useSyncedText(value: string, onValue: (v: string) => void): [string, (v: string) => void] {
  const [local, setLocal] = useState(value);
  useEffect(() => {
    setLocal((cur) => (cur.trim() === value.trim() ? cur : value));
  }, [value]);
  return [
    local,
    (v: string) => {
      setLocal(v);
      if (v.trim() !== value.trim()) onValue(v.trim());
    },
  ];
}

export function Field({
  label,
  htmlFor,
  hint,
  error,
  warn,
  aside,
  children,
}: {
  label: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  error?: string;
  warn?: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="fm-field">
      <div className="fm-label-row">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="fm-label">
            {label}
          </label>
        ) : (
          <span className="fm-label">{label}</span>
        )}
        {aside && <span className="fm-aside">{aside}</span>}
      </div>
      {children}
      {error && (
        <p className="fm-error" role="alert">
          {error}
        </p>
      )}
      {!error && warn && <p className="fm-warn">{warn}</p>}
      {hint && <p className="fm-hint">{hint}</p>}
    </div>
  );
}

export function TextInput({
  id,
  value,
  onValue,
  multiline,
  invalid,
  ...rest
}: {
  id: string;
  value: string;
  onValue(v: string): void;
  multiline?: boolean;
  invalid?: boolean;
  placeholder?: string;
  readOnly?: boolean;
  disabled?: boolean;
  className?: string;
  maxLength?: number;
  'aria-describedby'?: string;
}) {
  const [local, set] = useSyncedText(value, onValue);
  const common = { id, value: local, 'aria-invalid': invalid || undefined, ...rest, className: `field ${rest.className ?? ''}` };
  return multiline ? (
    <textarea {...common} rows={3} onChange={(e) => set(e.target.value)} />
  ) : (
    <input type="text" {...common} onChange={(e) => set(e.target.value)} />
  );
}

export function Switch({
  id,
  checked,
  onChange,
  children,
  disabled,
}: {
  id: string;
  checked: boolean;
  onChange(v: boolean): void;
  children: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      className="switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      <span>{children}</span>
    </button>
  );
}

/** A button that asks once more before doing something destructive. */
export function ConfirmButton({
  children,
  confirmLabel,
  onConfirm,
  className = 'btn btn-ghost btn-small',
}: {
  children: ReactNode;
  confirmLabel: string;
  onConfirm(): void;
  className?: string;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button type="button" className={className} onClick={() => setAsking(true)}>
        {children}
      </button>
    );
  }
  return (
    <span className="confirm" role="group" aria-label={confirmLabel}>
      <span className="confirm-q">{confirmLabel}</span>
      <button
        type="button"
        className="btn btn-danger btn-small"
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
        autoFocus
      >
        Yes
      </button>
      <button type="button" className="btn btn-ghost btn-small" onClick={() => setAsking(false)}>
        No
      </button>
    </span>
  );
}
