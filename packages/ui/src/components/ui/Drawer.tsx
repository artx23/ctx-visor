import { X } from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  type PointerEvent,
  type ReactNode,
} from 'react';

export interface DrawerProps {
  open: boolean;
  title: string;
  subtitle?: ReactNode;
  widthClass?: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}

export function Drawer({
  open,
  title,
  subtitle,
  widthClass = 'max-w-xl',
  onClose,
  footer,
  children,
}: DrawerProps) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pressedOutsideRef = useRef(false);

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
        closeButtonRef.current?.focus();
      }
    } else if (dialog.open) {
      dialog.close();
      restorePriorFocus();
    }
  }, [open]);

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
      onClose();
    };

    const handleNativeClose = () => {
      if (open && !dialog.open) {
        onClose();
      }
    };

    dialog.addEventListener('cancel', handleCancel);
    dialog.addEventListener('close', handleNativeClose);
    return () => {
      dialog.removeEventListener('cancel', handleCancel);
      dialog.removeEventListener('close', handleNativeClose);
    };
  }, [onClose, open]);

  const isBackdropPointerEvent = (event: PointerEvent<HTMLDialogElement>): boolean => {
    const dialog = dialogRef.current;
    if (!dialog || event.target !== dialog) {
      return false;
    }
    if (event.clientX === 0 && event.clientY === 0) {
      return false;
    }
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  const handlePointerDown = (event: PointerEvent<HTMLDialogElement>) => {
    pressedOutsideRef.current = isBackdropPointerEvent(event);
  };

  const handlePointerUp = (event: PointerEvent<HTMLDialogElement>) => {
    if (pressedOutsideRef.current && isBackdropPointerEvent(event)) {
      pressedOutsideRef.current = false;
      onClose();
      return;
    }
    pressedOutsideRef.current = false;
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      className={`my-0 mr-0 ml-auto h-dvh max-h-none w-full ${widthClass} rounded-none border-y-0 border-r-0 border-l border-visor-border-strong bg-visor-surface p-0 text-visor-fg shadow-2xl open:flex open:flex-col`}
    >
      <div className="flex items-start justify-between gap-3 border-b border-visor-border px-5 py-4">
        <div className="min-w-0">
          <h1 id={titleId} className="truncate text-base font-semibold text-visor-fg">
            {title}
          </h1>
          {subtitle && <div className="mt-1 text-ui text-visor-muted">{subtitle}</div>}
        </div>
        <button
          ref={closeButtonRef}
          type="button"
          aria-label="Close panel"
          onClick={onClose}
          className="inline-flex min-h-8 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-visor-border bg-visor-elevated px-3 py-1 text-ui font-medium text-visor-fg hover:border-visor-border-strong hover:bg-visor-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-visor-accent"
        >
          <X className="size-4" />
          Close
        </button>
      </div>

      {/* Nothing runs or re-renders behind a closed drawer. */}
      <div className="flex-1 overflow-y-auto px-5 py-4">{open && children}</div>

      {footer && (
        <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-visor-border bg-visor-elevated/40 px-5 py-3.5">
          {footer}
        </div>
      )}
    </dialog>
  );
}
