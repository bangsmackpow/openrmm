import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { Check, CircleAlert, ClipboardCheck, LoaderCircle, RefreshCw, X } from "lucide-react";
import { formatDateTime, friendlyError } from "#/lib/format";
import {
  approveRequestFn,
  cancelRequestFn,
  getApprovalsPageFn,
  rejectRequestFn,
  type ApprovalsPageData,
  type ApprovalRequestView,
} from "#/server/functions/approvals";

export const Route = createFileRoute("/_app/approvals")({
  loader: () => getApprovalsPageFn(),
  component: ApprovalsPage,
});

function statusBadgeClass(status: string): string {
  if (status === "executed") return "badge badge-ok";
  if (status === "pending") return "badge badge-warn";
  if (status === "approved") return "badge badge-run";
  if (status === "rejected" || status === "cancelled" || status === "expired") return "badge badge-muted";
  return "badge badge-muted";
}

function statusLabel(status: string): string {
  switch (status) {
    case "pending":
      return "Pending approval";
    case "approved":
      return "Approved - ready to use";
    case "executed":
      return "Executed";
    case "rejected":
      return "Rejected";
    case "cancelled":
      return "Cancelled";
    case "expired":
      return "Expired";
    default:
      return status;
  }
}

function ApprovalsPage() {
  const initial = Route.useLoaderData();
  const [data, setData] = useState<ApprovalsPageData>(initial);
  const [note, setNote] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function refresh() {
    setBusyId("refresh");
    try {
      setData(await getApprovalsPageFn());
      setError(null);
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusyId(null);
    }
  }

  async function decide(request: ApprovalRequestView, action: "approve" | "reject" | "cancel") {
    setBusyId(`${action}:${request.id}`);
    setError(null);
    setNotice(null);
    try {
      if (action === "approve") {
        const response = await approveRequestFn({ data: { approvalId: request.id, note: note.trim() || undefined } });
        setData(response.page);
        setNotice(
          response.grantIssued
            ? `Approved: ${request.title} on ${request.deviceName}. ${request.requestedByName} can now retry the action in the console within 15 minutes; the grant is consumed when it starts.`
            : `Approved and dispatched: ${request.title} on ${request.deviceName}${
                response.operationId ? ` (operation ${response.operationId})` : ""
              }.`,
        );
      } else if (action === "reject") {
        const response = await rejectRequestFn({ data: { approvalId: request.id, note: note.trim() || undefined } });
        setData(response.page);
        setNotice(`Rejected: ${request.title} on ${request.deviceName}.`);
      } else {
        const response = await cancelRequestFn({ data: { approvalId: request.id } });
        setData(response.page);
        setNotice(`Cancelled: ${request.title} on ${request.deviceName}.`);
      }
      setNote("");
    } catch (cause) {
      setError(friendlyError(cause));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="fade-in space-y-6" data-page="approvals">
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-brand-300">Two-person control</p>
          <h1 className="mt-1.5 flex items-center gap-2.5 text-[28px] font-semibold leading-tight tracking-tight text-mist-100">
            <ClipboardCheck className="h-6 w-6 text-brand-300" /> Approvals
          </h1>
          <p className="mt-1.5 max-w-3xl text-sm leading-relaxed text-mist-500">
            When a workspace requires approval for high-risk actions, requests wait here until a different workspace
            administrator approves or rejects them. Owners and admins can review script contents before deciding, and
            every decision is audited.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="badge badge-warn">{data.pendingCount} pending</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void refresh()}
            disabled={busyId !== null}
          >
            {busyId === "refresh" ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Refresh
          </button>
        </div>
      </header>

      {error && (
        <div role="alert" className="flex items-start gap-2.5 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-sm text-red-200">
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-xl border border-emerald-400/20 bg-emerald-400/[0.06] px-4 py-3 text-sm text-emerald-100">
          {notice}
        </div>
      )}

      <div className="panel p-4">
        <label className="block text-[11px] font-semibold uppercase tracking-[0.12em] text-mist-500" htmlFor="approval-note">
          Decision note (optional, shared across actions below)
        </label>
        <input
          id="approval-note"
          type="text"
          value={note}
          onChange={(event) => setNote(event.target.value)}
          maxLength={500}
          placeholder="Ticket number or reason for the decision"
          className="input mt-1.5 w-full"
        />
      </div>

      <div className="panel overflow-hidden">
        <div className="border-b border-white/[0.07] px-4 py-3">
          <h2 className="text-sm font-semibold text-mist-100">Approval requests</h2>
          <p className="mt-0.5 text-xs text-mist-500">Pending requests appear first; approved requests execute immediately once the endpoint is online.</p>
        </div>
        {data.requests.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-mist-500">No approval requests yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-white/[0.02] text-[10px] uppercase tracking-[0.12em] text-mist-500">
                <tr>
                  <th className="px-4 py-2.5 font-semibold">Request</th>
                  <th className="px-4 py-2.5 font-semibold">Device</th>
                  <th className="px-4 py-2.5 font-semibold">Requested by</th>
                  <th className="px-4 py-2.5 font-semibold">Status</th>
                  <th className="px-4 py-2.5 font-semibold">Created / decided</th>
                  <th className="px-4 py-2.5 text-right font-semibold">Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.requests.map((request) => (
                  <tr key={request.id} className="border-t border-white/[0.05] align-top">
                    <td className="px-4 py-3">
                      <p className="font-semibold text-mist-100">{request.title}</p>
                      <p className="mt-0.5 text-mist-500">{request.actionLabel}</p>
                      {Object.keys(request.details).length > 0 && (
                        <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px] text-mist-400">
                          {Object.entries(request.details).map(([label, value]) => (
                            <div key={label} className="contents">
                              <dt className="text-mist-500">{label}:</dt>
                              <dd className="break-words">{value}</dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      {request.scriptBody !== null && (
                        <div className="mt-2 max-w-[560px]" data-testid={`approval-script-${request.id}`}>
                          <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-mist-500">
                            Script contents (visible to owners/admins)
                          </p>
                          <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-white/[0.08] bg-black/30 p-2.5 font-mono text-[11px] leading-relaxed text-mist-200">
                            {request.scriptBody || "(empty script)"}
                          </pre>
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3 text-mist-300">{request.deviceName}</td>
                    <td className="px-4 py-3">
                      <p className="text-mist-200">{request.requestedByName}</p>
                      <p className="text-[11px] text-mist-500">{request.requestedByEmail}</p>
                      {request.isOwnRequest && <span className="mt-1 inline-block badge badge-muted">Your request</span>}
                    </td>
                    <td className="px-4 py-3">
                      <span className={statusBadgeClass(request.status)}>{statusLabel(request.status)}</span>
                      {request.status === "approved" && (
                        <p className="mt-1 max-w-[220px] text-[11px] leading-relaxed text-mist-400">
                          {request.isOwnRequest
                            ? "Return to the console and retry the action to consume this grant."
                            : `Waiting for ${request.requestedByName} to start it.`}
                          {request.grantExpiresAt ? (
                            <span className="mt-0.5 block text-mist-500" suppressHydrationWarning>
                              Valid until {formatDateTime(request.grantExpiresAt)}
                            </span>
                          ) : null}
                        </p>
                      )}
                      {request.decisionNote && <p className="mt-1 max-w-[180px] break-words text-[11px] text-mist-500">{request.decisionNote}</p>}
                    </td>
                    <td className="px-4 py-3 text-[11px] text-mist-500">
                      <p>{formatDateTime(request.createdAt)}</p>
                      {request.decidedAt && (
                        <p className="mt-0.5">
                          {request.decidedByName ?? "Admin"} - {formatDateTime(request.decidedAt)}
                        </p>
                      )}
                      {request.executedAt && <p className="mt-0.5 text-emerald-300">Executed {formatDateTime(request.executedAt)}</p>}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        {request.canDecide && (
                          <>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => void decide(request, "approve")}
                              disabled={busyId !== null}
                              data-testid={`approval-approve-${request.id}`}
                            >
                              {busyId === `approve:${request.id}` ? (
                                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Check className="h-3.5 w-3.5" />
                              )}
                              Approve
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm text-red-200"
                              onClick={() => void decide(request, "reject")}
                              disabled={busyId !== null}
                              data-testid={`approval-reject-${request.id}`}
                            >
                              {busyId === `reject:${request.id}` ? (
                                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <X className="h-3.5 w-3.5" />
                              )}
                              Reject
                            </button>
                          </>
                        )}
                        {request.status === "pending" && request.isOwnRequest && data.canAdmin && (
                          <span className="text-[11px] text-mist-500">Needs another admin</span>
                        )}
                        {request.canCancel && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void decide(request, "cancel")}
                            disabled={busyId !== null}
                          >
                            {busyId === `cancel:${request.id}` ? (
                              <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <X className="h-3.5 w-3.5" />
                            )}
                            Cancel
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
