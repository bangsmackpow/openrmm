import { LoaderCircle, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useAppAccess } from "#/lib/access-client";

interface PatchRebootCountdownProps {
  rebootScheduledAt: string | null | undefined;
  onCancel: () => void;
  canceling?: boolean;
  className?: string;
}

/**
 * Shows the live 60-second restart countdown reported by the endpoint and
 * keeps the Cancel restart action available across page refreshes.
 */
export function PatchRebootCountdown({ rebootScheduledAt, onCancel, canceling = false, className = "" }: PatchRebootCountdownProps) {
  const access = useAppAccess();
  const canCancel = access.permissions.patches;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  if (!rebootScheduledAt) return null;
  const target = Date.parse(rebootScheduledAt);
  if (!Number.isFinite(target) || target <= now) return null;
  const seconds = Math.max(0, Math.ceil((target - now) / 1000));

  return (
    <div
      role="status"
      className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-400/25 bg-amber-400/[0.08] px-3 py-2 text-xs text-amber-100 ${className}`}
    >
      <span className="inline-flex items-center gap-1.5">
        <RotateCcw className="h-3.5 w-3.5" />
        Endpoint restart scheduled in <strong className="font-semibold tabular-nums">{seconds}s</strong>
      </span>
      {canCancel ? (
        <button
          type="button"
          onClick={onCancel}
          disabled={canceling}
          className="btn btn-sm"
          data-testid="patch-cancel-reboot"
        >
          {canceling && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
          Cancel restart
        </button>
      ) : (
        <span className="text-[10.5px] text-amber-200/70">Restart cancellation disabled by policy</span>
      )}
    </div>
  );
}
