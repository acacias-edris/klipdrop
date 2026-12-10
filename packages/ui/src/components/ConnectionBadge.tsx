import type { ConnectionPath } from "../types";

export interface ConnectionBadgeProps {
  path: ConnectionPath;
  relayRemainingMb?: number;
  relayCapMb?: number;
  showRelayGauge?: boolean;
}

const PATH_CONFIG: Record<
  ConnectionPath,
  { label: string; colorVar: string; neutral?: boolean }
> = {
  local: {
    label: "This device",
    colorVar: "var(--text-secondary)",
    neutral: true,
  },
  lan: {
    label: "LAN Direct",
    colorVar: "var(--status-lan)",
  },
  p2p: {
    label: "P2P Direct",
    colorVar: "var(--status-p2p)",
  },
  relay: {
    label: "Encrypted Relay",
    colorVar: "var(--status-relay)",
  },
};

export function ConnectionBadge({
  path,
  relayRemainingMb,
  relayCapMb = 1024,
  showRelayGauge = false,
}: ConnectionBadgeProps) {
  const cfg = PATH_CONFIG[path];
  const hasRelayMeter =
    path === "relay" && showRelayGauge && typeof relayRemainingMb === "number";
  const remainingRatio = hasRelayMeter
    ? Math.max(0, Math.min(1, relayRemainingMb / Math.max(1, relayCapMb)))
    : 0;

  return (
    <div className="inline-flex min-w-0 flex-col gap-1 select-none">
      <span
        className="inline-flex h-6 w-fit max-w-full items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--border-subtle)] px-2.5 text-[12px] font-medium leading-tight kd-transition"
        style={{
          color: cfg.neutral ? "var(--text-secondary)" : "var(--text-primary)",
          backgroundColor: cfg.neutral
            ? "var(--bg-elevated)"
            : `color-mix(in srgb, ${cfg.colorVar} 12%, var(--bg-elevated))`,
        }}
      >
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: cfg.colorVar }}
          aria-hidden="true"
        />
        <span className="truncate">{cfg.label}</span>
      </span>

      {hasRelayMeter ? (
        <div
          className="flex flex-col gap-1"
          title={`${relayRemainingMb} MB of ${relayCapMb} MB daily relay remaining`}
        >
          <span className="font-mono-data whitespace-nowrap text-[12px] text-[var(--text-secondary)]">
            {relayRemainingMb}&nbsp;MB left
          </span>
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
            <div
              className="h-full rounded-full kd-transition"
              style={{
                width: `${Math.round(remainingRatio * 100)}%`,
                backgroundColor: "var(--status-relay)",
              }}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
