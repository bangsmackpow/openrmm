import { Link } from "@tanstack/react-router";

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <Link to="/" className="flex items-center gap-3 no-underline">
      <span className="brand-mark" aria-hidden="true">
        B
      </span>
      {!compact && (
        <span className="leading-tight">
          <span className="block text-[14px] font-bold tracking-tight text-mist-100">BuiltNetwork</span>
          <span className="block text-[10px] font-bold uppercase tracking-[0.22em] text-brand-300/80">RMM Console</span>
        </span>
      )}
    </Link>
  );
}
