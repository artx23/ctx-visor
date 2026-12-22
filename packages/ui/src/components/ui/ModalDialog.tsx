import {
  useEffect,
  useId,
  useRef,
  type ReactNode,
  type RefObject,
} from 'react';

export interface ModalDialogProps {
  open: boolean;
  title: string;
  icon?: ReactNode;
  titleAs?: 'h1' | 'h2';
  subtitle?: ReactNode;
  dismissible?: boolean;
  onDismiss?: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
  focusTriggerKey?: string;
  footer?: ReactNode;
  children: ReactNode;
}

export function ModalDialog({
  open,
  title,
  icon,
  titleAs = 'h2',
  subtitle,
  dismissible = true,
  onDismiss,
  initialFocusRef,
  focusTriggerKey,
  footer,
  children,
}: ModalDialogProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const restorePriorFocus = () => {
    const prior = previousFocusRef.current;
    previousFocusRef.current = null;
    if (prior && typeof prior.focus === 'function' && document.contains(prior)) {
      prior.focus();
    }
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (open) {
      if (!dialog.open) {
        if (document.activeElement instanceof HTMLElement) {
          previousFocusRef.current = document.activeElement;
        }
        dialog.showModal();
      }
      if (initialFocusRef?.current) {
        initialFocusRef.current.focus();
      }
    } else if (dialog.open) {
      dialog.close();
      restorePriorFocus();
    }
  }, [focusTriggerKey, initialFocusRef, open]);

  useEffect(() => {
    return () => {
      const dialog = dialogRef.current;
      if (dialog?.open) {
        dialog.close();
      }
      restorePriorFocus();
    };
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    const handleCancel = (event: Event) => {
      event.preventDefault();
      if (dismissible) {
        onDismiss?.();
      }
    };

    const handleClose = () => {
      if (open && !dialog.open) {
        if (dismissible) {
          onDismiss?.();
        } else {
          dialog.showModal();
          initialFocusRef?.current?.focus();
        }
      }
    };

    dialog.addEventListener('cancel', handleCancel);
    dialog.addEventListener('close', handleClose);
    return () => {
      dialog.removeEventListener('cancel', handleCancel);
      dialog.removeEventListener('close', handleClose);
    };
  }, [dismissible, initialFocusRef, onDismiss, open]);

  const TitleTag = titleAs;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="m-auto w-full max-w-2xl rounded-xl border border-visor-border-strong bg-visor-surface p-0 text-visor-fg shadow-2xl open:flex open:flex-col"
    >
      <div className="flex items-start gap-3 border-b border-visor-border px-5 py-4">
        {icon}
        <div className="min-w-0">
          <TitleTag id={titleId} className="text-base font-semibold text-visor-fg">
            {title}
          </TitleTag>
          {subtitle && <div className="mt-1 text-ui text-visor-muted">{subtitle}</div>}
        </div>
      </div>

      <div className="max-h-[65vh] overflow-y-auto px-5 py-4">{children}</div>

      {footer && (
        <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-visor-border bg-visor-elevated/40 px-5 py-3.5">
          {footer}
        </div>
      )}
    </dialog>
  );
}
