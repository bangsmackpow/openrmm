import type { JobStatus } from "@rmm/protocol";
import { jobStatusBadgeClass, jobStatusLabel } from "#/lib/format";

export function JobStatusBadge({ status }: { status: JobStatus }) {
  const live =
    status === "running" || status === "received" || status === "dispatched" || status === "queued" || status === "cancelling";
  return (
    <span className={jobStatusBadgeClass(status)}>
      {live && <span className="h-1.5 w-1.5 rounded-full bg-sky-300 dot-pulse" aria-hidden="true" />}
      {jobStatusLabel(status)}
    </span>
  );
}
