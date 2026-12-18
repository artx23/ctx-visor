import { useEffect, useRef, useState } from 'react';
import {
  Badge,
  Button,
  EmptyState,
  JsonViewer,
  ModalDialog,
  ProgressBar,
} from '../../components/ui';
import {
  escapeVisualSpoofingText,
  REDACTED_PLACEHOLDER_REGEX,
  renderRedactedHighlight,
} from '../../lib/format';
import type { PendingApprovalItem } from '../../types/studio';

const REQUEST_TRANSITION_COOLDOWN_MS = 450;

function useRemainingApprovalMs(
  expiresAt: string | undefined,
  fallbackTimeoutMs: number,
  active: boolean,
): number {
  const computeRemaining = () => {
    if (!expiresAt) {
      return 0;
    }
    const expiresMs = Date.parse(expiresAt);
    return Number.isFinite(expiresMs) ? Math.max(0, expiresMs - Date.now()) : fallbackTimeoutMs;
  };

  const [remainingMs, setRemainingMs] = useState<number>(computeRemaining);

  useEffect(() => {
    setRemainingMs(computeRemaining());
    if (!active || !expiresAt) {
      return;
    }
    const id = setInterval(() => {
      setRemainingMs(computeRemaining());
    }, 200);
    return () => clearInterval(id);
  }, [active, expiresAt, fallbackTimeoutMs]);

  return remainingMs;
}

function ApprovalCountdownBadge({
  expiresAt,
  timeoutMs,
  active,
  onExpiredChange,
}: {
  expiresAt: string;
  timeoutMs: number;
  active: boolean;
  onExpiredChange?: (expired: boolean) => void;
}) {
  const remainingMs = useRemainingApprovalMs(expiresAt, timeoutMs, active);
  const isExpired = remainingMs <= 0;

  useEffect(() => {
    onExpiredChange?.(isExpired);
  }, [isExpired, onExpiredChange]);

  const remainingSec = (remainingMs / 1_000).toFixed(1);
  return (
    <Badge tone={remainingMs < 10_000 ? 'danger' : 'warn'} dot pulse={!isExpired}>
      {isExpired ? 'Auto-blocking...' : `Auto-blocks in ${remainingSec}s`}
    </Badge>
  );
}

function ApprovalCountdownBar({
  expiresAt,
  timeoutMs,
  label,
  active,
}: {
  expiresAt: string;
  timeoutMs: number;
  label: string;
  active: boolean;
}) {
  const remainingMs = useRemainingApprovalMs(expiresAt, timeoutMs, active);
  const wholeSeconds = Math.ceil(remainingMs / 1_000);

  return (
    <ProgressBar
      value={remainingMs}
      max={timeoutMs}
      valueText={`${wholeSeconds} seconds remaining`}
      tone={remainingMs < 10_000 ? 'danger' : 'warn'}
      label={label}
    />
  );
}

export interface ApprovalGateModalProps {
  approvals: PendingApprovalItem[];
  minimized: boolean;
  connectionLive: boolean;
  onMinimizeChange: (minimized: boolean) => void;
  onResolve: (requestId: string, approved: boolean, reason?: string) => Promise<boolean>;
}

export function ApprovalGateModal({
  approvals,
  minimized,
  connectionLive,
  onMinimizeChange,
  onResolve,
}: ApprovalGateModalProps) {
  const active = approvals[0] ?? null;
  const isOpen = active !== null && !minimized;
  const blockButtonRef = useRef<HTMLButtonElement>(null);

  const [submittingIds, setSubmittingIds] = useState<Set<string>>(() => new Set());
  const [transitionLocked, setTransitionLocked] = useState(false);
  const [activeExpired, setActiveExpired] = useState(false);

  const activeRequestId = active?.requestId;

  useEffect(() => {
    if (!activeRequestId) {
      setTransitionLocked(false);
      setActiveExpired(false);
      return;
    }
    setActiveExpired(false);
    setTransitionLocked(true);
    const timer = setTimeout(() => {
      setTransitionLocked(false);
    }, REQUEST_TRANSITION_COOLDOWN_MS);
    return () => clearTimeout(timer);
  }, [activeRequestId]);

  const isSubmittingActive = active ? submittingIds.has(active.requestId) : false;
  const controlsDisabled = !active || !connectionLive || isSubmittingActive || transitionLocked;
  const approveDisabled = controlsDisabled || activeExpired;

  const handleDecision = async (targetRequestId: string, approved: boolean) => {
    setSubmittingIds((prev) => new Set(prev).add(targetRequestId));
    try {
      await onResolve(
        targetRequestId,
        approved,
        approved ? undefined : 'Blocked by user in ctx-visor Web Studio.',
      );
    } finally {
      setSubmittingIds((prev) => {
        const next = new Set(prev);
        next.delete(targetRequestId);
        return next;
      });
    }
  };

  const safeServer = active ? escapeVisualSpoofingText(active.serverName) : '';
  const safeTool = active ? escapeVisualSpoofingText(active.toolName) : '';
  const safeReason = active ? escapeVisualSpoofingText(active.reason) : '';
  const safeRuleId = active?.ruleId ? escapeVisualSpoofingText(active.ruleId) : undefined;

  return (
    <ModalDialog
      open={isOpen}
      dismissible
      initialFocusRef={blockButtonRef}
      focusTriggerKey={activeRequestId}
      onDismiss={() => onMinimizeChange(true)}
      title={
        active
          ? `Approval Required · ${safeServer} / ${safeTool}`
          : 'Approval Gate'
      }
      subtitle={
        active ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <ApprovalCountdownBadge
              expiresAt={active.expiresAt}
              timeoutMs={active.timeoutMs}
              active={isOpen}
              onExpiredChange={setActiveExpired}
            />
            {approvals.length > 1 && (
              <Badge tone="neutral">Queue: 1 of {approvals.length}</Badge>
            )}
            {safeRuleId && <Badge tone="accent">Rule: {safeRuleId}</Badge>}
          </div>
        ) : undefined
      }
      footer={
        active ? (
          <>
            <Button
              variant="ghost"
              size="md"
              disabled={isSubmittingActive}
              onClick={() => onMinimizeChange(true)}
            >
              Inspect Studio First
            </Button>
            <Button
              ref={blockButtonRef}
              variant="danger"
              size="md"
              disabled={controlsDisabled}
              onClick={() => void handleDecision(active.requestId, false)}
            >
              Block Tool Call
            </Button>
            <Button
              variant="primary"
              size="md"
              disabled={approveDisabled}
              onClick={() => void handleDecision(active.requestId, true)}
            >
              Approve Execution
            </Button>
          </>
        ) : undefined
      }
    >
      {active && (
        <div key={active.requestId} className="flex flex-col gap-3.5">
          <ApprovalCountdownBar
            expiresAt={active.expiresAt}
            timeoutMs={active.timeoutMs}
            label="Remaining approval countdown"
            active={isOpen}
          />

          <div className="rounded-lg border border-visor-warn/40 bg-visor-warn/10 p-3 text-xs leading-relaxed text-visor-fg">
            <span className="font-mono font-semibold text-visor-warn uppercase">
              Policy Trigger:{' '}
            </span>
            {safeReason}
          </div>

          <JsonViewer
            title="Sanitized Tool Arguments"
            value={active.redactedArguments}
            maxHeightClass="max-h-[280px]"
            highlightRegex={REDACTED_PLACEHOLDER_REGEX}
            renderHighlight={renderRedactedHighlight}
          />

          <p className="text-[11px] text-visor-muted">
            Blocking or letting the timer expire returns a structured MCP{' '}
            <code className="font-mono text-visor-fg">isError: true</code> tool result so the coding
            agent handles the refusal cleanly without dropping the stdio connection.
          </p>
        </div>
      )}
    </ModalDialog>
  );
}

export interface ApprovalQueueViewProps {
  approvals: PendingApprovalItem[];
  connectionLive: boolean;
  onResolve: (requestId: string, approved: boolean, reason?: string) => Promise<boolean>;
}

function ApprovalQueueCard({
  item,
  connectionLive,
  isSubmitting,
  onDecide,
}: {
  item: PendingApprovalItem;
  connectionLive: boolean;
  isSubmitting: boolean;
  onDecide: (requestId: string, approved: boolean) => void;
}) {
  const [expired, setExpired] = useState(false);
  const safeServer = escapeVisualSpoofingText(item.serverName);
  const safeTool = escapeVisualSpoofingText(item.toolName);
  const safeReason = escapeVisualSpoofingText(item.reason);

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-visor-warn/45 bg-visor-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <ApprovalCountdownBadge
            expiresAt={item.expiresAt}
            timeoutMs={item.timeoutMs}
            active
            onExpiredChange={setExpired}
          />
          <h2 className="font-mono text-sm font-semibold text-visor-fg">
            {safeServer} / {safeTool}
          </h2>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="danger"
            size="sm"
            disabled={!connectionLive || isSubmitting}
            onClick={() => onDecide(item.requestId, false)}
          >
            Block Call
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!connectionLive || isSubmitting || expired}
            onClick={() => onDecide(item.requestId, true)}
          >
            Approve
          </Button>
        </div>
      </div>

      <ApprovalCountdownBar
        expiresAt={item.expiresAt}
        timeoutMs={item.timeoutMs}
        label={`Countdown for ${safeTool}`}
        active
      />

      <p className="text-xs text-visor-muted">
        <span className="font-mono font-semibold text-visor-warn uppercase">Reason: </span>
        {safeReason}
      </p>

      <JsonViewer
        title="Sanitized Tool Arguments"
        value={item.redactedArguments}
        maxHeightClass="max-h-[240px]"
        highlightRegex={REDACTED_PLACEHOLDER_REGEX}
        renderHighlight={renderRedactedHighlight}
      />
    </div>
  );
}

export function ApprovalQueueView({
  approvals,
  connectionLive,
  onResolve,
}: ApprovalQueueViewProps) {
  const [submittingIds, setSubmittingIds] = useState<Set<string>>(() => new Set());

  if (approvals.length === 0) {
    return (
      <EmptyState
        title="No pending approval requests"
        description="Destructive SQL, shell mutations, and out-of-workspace path accesses intercepted by Policy Gate appear here for visual confirmation."
      />
    );
  }

  const handleQueueDecision = async (requestId: string, approved: boolean) => {
    setSubmittingIds((prev) => new Set(prev).add(requestId));
    try {
      await onResolve(
        requestId,
        approved,
        approved ? undefined : 'Blocked by user in ctx-visor Web Studio.',
      );
    } finally {
      setSubmittingIds((prev) => {
        const next = new Set(prev);
        next.delete(requestId);
        return next;
      });
    }
  };

  return (
    <div className="flex flex-col gap-4">
      {approvals.map((item) => (
        <ApprovalQueueCard
          key={item.requestId}
          item={item}
          connectionLive={connectionLive}
          isSubmitting={submittingIds.has(item.requestId)}
          onDecide={(reqId, approved) => void handleQueueDecision(reqId, approved)}
        />
      ))}
    </div>
  );
}
