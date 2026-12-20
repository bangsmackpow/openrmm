import { useNavigate } from "@tanstack/react-router";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  BarChart3,
  Building2,
  ClipboardCheck,
  CornerDownLeft,
  FileText,
  Layers,
  LayoutDashboard,
  LoaderCircle,
  MapPin,
  MonitorSmartphone,
  Package,
  ScrollText,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  matchesPalettePage,
  visiblePalettePages,
  type PalettePageDefinition,
} from "#/lib/command-palette";
import { friendlyError } from "#/lib/format";
import { searchDevicesFn, type QuickDeviceHit } from "#/server/functions/search";

function pageIcon(id: string): React.ReactNode {
  switch (id) {
    case "overview":
      return <LayoutDashboard className="h-4 w-4" />;
    case "devices":
      return <MonitorSmartphone className="h-4 w-4" />;
    case "sites":
      return <MapPin className="h-4 w-4" />;
    case "groups":
      return <Layers className="h-4 w-4" />;
    case "software":
      return <Package className="h-4 w-4" />;
    case "scripts":
      return <FileText className="h-4 w-4" />;
    case "patches":
      return <Shield className="h-4 w-4" />;
    case "vulnerabilities":
      return <ShieldAlert className="h-4 w-4" />;
    case "reports":
      return <BarChart3 className="h-4 w-4" />;
    case "approvals":
      return <ClipboardCheck className="h-4 w-4" />;
    case "monitoring":
      return <Activity className="h-4 w-4" />;
    case "audit":
      return <ScrollText className="h-4 w-4" />;
    case "settings":
      return <Settings className="h-4 w-4" />;
    case "security":
      return <ShieldCheck className="h-4 w-4" />;
    case "team":
      return <Users className="h-4 w-4" />;
    case "admin":
      return <Building2 className="h-4 w-4" />;
    default:
      return <Search className="h-4 w-4" />;
  }
}

type PaletteItem =
  | {
      key: string;
      kind: "page";
      label: string;
      description: string;
      icon: React.ReactNode;
      page: PalettePageDefinition;
    }
  | {
      key: string;
      kind: "device";
      label: string;
      description: string;
      icon: React.ReactNode;
      device: QuickDeviceHit;
    };

function deviceDescription(hit: QuickDeviceHit): string {
  return [hit.hostname !== hit.name ? hit.hostname : "", hit.siteName, hit.lanIp, hit.osVersion]
    .filter(Boolean)
    .join(" · ") || "Device";
}

export function CommandPalette({
  open,
  onOpenChange,
  canAdmin,
  platformAdmin,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canAdmin: boolean;
  platformAdmin: boolean;
}) {
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [query, setQuery] = useState("");
  const [devices, setDevices] = useState<QuickDeviceHit[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [devicesError, setDevicesError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    setQuery("");
    setDevices([]);
    setDevicesError(null);
    setDevicesLoading(false);
    setActiveIndex(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => {
      window.clearTimeout(timer);
      document.body.style.overflow = previousOverflow;
      previousFocusRef.current?.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setDevices([]);
      setDevicesError(null);
      setDevicesLoading(false);
      return;
    }
    let cancelled = false;
    setDevicesLoading(true);
    const timer = window.setTimeout(async () => {
      try {
        const results = await searchDevicesFn({ data: { query: trimmed } });
        if (cancelled) return;
        setDevices(results);
        setDevicesError(null);
      } catch (cause) {
        if (cancelled) return;
        setDevices([]);
        setDevicesError(friendlyError(cause));
      } finally {
        if (!cancelled) setDevicesLoading(false);
      }
    }, 140);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  const allowedPages = useMemo(() => visiblePalettePages({ canAdmin, platformAdmin }), [canAdmin, platformAdmin]);
  const items = useMemo<PaletteItem[]>(() => {
    const pageItems = allowedPages
      .filter((page) => matchesPalettePage(page, query))
      .map<PaletteItem>((page) => ({
        key: `page:${page.id}`,
        kind: "page",
        label: page.label,
        description: "Workspace page",
        icon: pageIcon(page.id),
        page,
      }));
    const deviceItems = devices.map<PaletteItem>((device) => ({
      key: `device:${device.id}`,
      kind: "device",
      label: device.name,
      description: deviceDescription(device),
      icon: <MonitorSmartphone className="h-4 w-4" />,
      device,
    }));
    return [...pageItems, ...deviceItems];
  }, [allowedPages, devices, query]);

  useEffect(() => {
    setActiveIndex((previous) => (items.length === 0 ? 0 : Math.min(previous, items.length - 1)));
  }, [items.length]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, open]);

  if (!open) return null;

  function selectItem(item: PaletteItem | undefined) {
    if (!item) return;
    onOpenChange(false);
    if (item.kind === "device") {
      void navigate({ to: "/devices/$deviceId", params: { deviceId: item.device.id } });
    } else {
      void navigate({ to: item.page.to as never });
    }
  }

  function handleKeyDown(event: React.KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault();
      onOpenChange(false);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      inputRef.current?.focus();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((index) => (index + 1) % items.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((index) => (index - 1 + items.length) % items.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      selectItem(items[activeIndex]);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-overlay px-4 pt-[12vh]"
      role="dialog"
      aria-modal="true"
      aria-label="Quick jump"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onOpenChange(false);
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="panel w-full max-w-xl overflow-hidden" data-testid="command-palette">
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 flex-none text-mist-500" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-autocomplete="list"
            aria-activedescendant={items[activeIndex] ? `command-palette-item-${activeIndex}` : undefined}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            className="min-w-0 flex-1 border-0 bg-transparent p-0 text-sm text-mist-100 outline-none placeholder:text-mist-500"
            placeholder="Jump to a page or search devices..."
            data-testid="command-palette-input"
          />
          {devicesLoading && <LoaderCircle className="h-4 w-4 flex-none animate-spin text-mist-500" />}
          <kbd className="hidden rounded border border-line px-1.5 py-0.5 font-mono text-[10px] text-mist-500 sm:inline">
            ESC
          </kbd>
        </div>

        <div
          id="command-palette-list"
          role="listbox"
          aria-label="Quick jump results"
          className="max-h-[min(58vh,420px)] overflow-y-auto p-2"
        >
          {items.length === 0 ? (
            <div className="px-3 py-8 text-center">
              <p className="text-sm font-medium text-mist-300">
                {devicesLoading ? "Searching..." : "No matching pages or devices"}
              </p>
              <p className="mt-1 text-xs text-mist-500">
                {devicesError ?? "Try a device name, hostname, site, IP, or workspace page."}
              </p>
            </div>
          ) : (
            items.map((item, index) => {
              const active = index === activeIndex;
              return (
                <button
                  key={item.key}
                  id={`command-palette-item-${index}`}
                  ref={(element) => {
                    itemRefs.current[index] = element;
                  }}
                  type="button"
                  role="option"
                  aria-selected={active}
                  tabIndex={-1}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectItem(item)}
                  className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors ${
                    active ? "bg-brand-400/10 text-mist-100" : "text-mist-300 hover:bg-surface-subtle"
                  }`}
                >
                  <span
                    className={`grid h-8 w-8 flex-none place-items-center rounded-lg border ${
                      active ? "border-brand-400/30 bg-brand-400/10 text-brand-300" : "border-line bg-surface-subtle text-mist-500"
                    }`}
                  >
                    {item.icon}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{item.label}</span>
                    <span className="block truncate text-[11px] text-mist-500">{item.description}</span>
                  </span>
                  {item.kind === "device" && <span className="badge badge-muted flex-none">Device</span>}
                  {active && <CornerDownLeft className="h-3.5 w-3.5 flex-none text-brand-300" />}
                </button>
              );
            })
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2.5 text-[10.5px] text-mist-500">
          <span>{devicesError ? devicesError : "Search pages, devices, sites, and IPs"}</span>
          <span className="flex items-center gap-2.5">
            <span className="inline-flex items-center gap-1">
              <ArrowUp className="h-3 w-3" />
              <ArrowDown className="h-3 w-3" />
              Navigate
            </span>
            <span className="inline-flex items-center gap-1">
              <CornerDownLeft className="h-3 w-3" />
              Open
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}
