import * as Tooltip from "@radix-ui/react-tooltip";
import {
  Globe,
  Laptop,
  Monitor,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Tablet,
} from "lucide-react";
import type { DeviceOs, PeerDevice } from "../types";
import { ConnectionBadge } from "./ConnectionBadge";

export interface DeviceCardProps {
  device: PeerDevice;
  selected?: boolean;
  onSelect?: (device: PeerDevice) => void;
  onSendFile?: (device: PeerDevice) => void;
  onToggleTrust?: (deviceId: string) => void;
}

function OsIcon({ os }: { os: DeviceOs }) {
  const iconClass = "h-4 w-4 text-[var(--text-secondary)] shrink-0";
  switch (os) {
    case "android":
      return <Smartphone className={iconClass} strokeWidth={1.75} aria-hidden="true" />;
    case "ios":
      return <Tablet className={iconClass} strokeWidth={1.75} aria-hidden="true" />;
    case "macos":
    case "linux":
      return <Laptop className={iconClass} strokeWidth={1.75} aria-hidden="true" />;
    case "windows":
      return <Monitor className={iconClass} strokeWidth={1.75} aria-hidden="true" />;
    case "web":
      return <Globe className={iconClass} strokeWidth={1.75} aria-hidden="true" />;
  }
}

export function DeviceCard({
  device,
  selected = false,
  onSelect,
  onSendFile,
  onToggleTrust,
}: DeviceCardProps) {
  const isRelay =
    device.path === "relay" && typeof device.relayRemainingMb === "number";
  const relayCap = device.relayCapMb ?? 1024;
  const relayPercent = isRelay
    ? Math.max(
        0,
        Math.min(
          100,
          Math.round(((device.relayRemainingMb ?? 0) / Math.max(1, relayCap)) * 100)
        )
      )
    : 0;

  return (
    <Tooltip.Provider delayDuration={250}>
      <div
        data-selected={selected ? "true" : "false"}
        className="grid gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 kd-transition select-none hover:border-[var(--border-strong)] data-[selected=true]:border-[var(--accent-primary)] data-[selected=true]:bg-[var(--bg-surface)]"
      >
        <div className="flex min-h-[32px] items-center justify-between gap-2 max-md:min-h-[44px]">
          {!device.isThisDevice && onSelect ? (
            <button
              type="button"
              onClick={() => onSelect(device)}
              aria-pressed={selected}
              className="kd-focus-ring flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[8px] text-left max-md:h-11"
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                <OsIcon os={device.os} />
              </span>
              <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-[var(--text-primary)]">
                {device.name}
              </span>
            </button>
          ) : (
            <div className="flex h-8 min-w-0 flex-1 items-center gap-2 max-md:h-11">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
                <OsIcon os={device.os} />
              </span>
              <span className="truncate text-[14px] font-semibold text-[var(--text-primary)]">
                {device.name}
              </span>
              {device.isThisDevice ? (
                <span className="shrink-0 text-[12px] text-[var(--text-secondary)]">
                  · This Device
                </span>
              ) : null}
            </div>
          )}

          {!device.isThisDevice && !device.isGuest ? (
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <button
                  type="button"
                  onClick={() => onToggleTrust?.(device.id)}
                  aria-label={
                    device.trusted
                      ? `${device.name}: Trusted auto-accept enabled. Click to require approval.`
                      : `${device.name}: Approval required for incoming drops. Click to trust.`
                  }
                  className="kd-focus-ring flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border border-transparent kd-transition hover:border-[var(--border-subtle)] hover:bg-[var(--bg-elevated)] max-md:h-11 max-md:w-11"
                  style={{
                    color: device.trusted
                      ? "var(--status-lan)"
                      : "var(--text-secondary)",
                  }}
                >
                  {device.trusted ? (
                    <ShieldCheck
                      className="h-3.5 w-3.5"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  ) : (
                    <ShieldAlert
                      className="h-3.5 w-3.5"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                  )}
                </button>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  sideOffset={6}
                  className="kd-shadow-floating z-50 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] select-none"
                >
                  {device.trusted
                    ? "Trusted · Auto-accepts drops"
                    : "Untrusted · Ask before saving"}
                  <Tooltip.Arrow className="fill-[var(--border-subtle)]" />
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          ) : device.isGuest ? (
            <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-relay)]">
              Guest
            </span>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1 truncate">
            <ConnectionBadge path={device.path} showRelayGauge={false} />
          </div>

          {!device.isThisDevice && onSendFile ? (
            <Tooltip.Root>
              <Tooltip.Trigger asChild>
                <button
                  type="button"
                  onClick={() => onSendFile(device)}
                  aria-label={`Send to ${device.name}`}
                  className="kd-focus-ring ml-auto flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-canvas)] max-md:size-11"
                >
                  <Send className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                </button>
              </Tooltip.Trigger>
              <Tooltip.Portal>
                <Tooltip.Content
                  sideOffset={6}
                  className="kd-shadow-floating z-50 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--text-primary)] select-none"
                >
                  Send to {device.name}
                  <Tooltip.Arrow className="fill-[var(--border-subtle)]" />
                </Tooltip.Content>
              </Tooltip.Portal>
            </Tooltip.Root>
          ) : device.isGuest ? (
            <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--status-relay)]">
              Guest
            </span>
          ) : null}
        </div>

        {isRelay ? (
          <div
            className="flex flex-col gap-1.5 border-t border-[var(--border-subtle)] pt-2.5"
            title={`${device.relayRemainingMb} MB of ${relayCap} MB daily relay remaining`}
          >
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="text-[var(--text-secondary)]">Daily relay</span>
              <span className="font-mono-data tabular-nums text-[var(--text-secondary)]">
                {`${device.relayRemainingMb} MB left`}
              </span>
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border-subtle)]">
              <div
                className="h-full rounded-full kd-transition"
                style={{
                  width: `${relayPercent}%`,
                  backgroundColor: "var(--status-relay)",
                }}
              />
            </div>
          </div>
        ) : null}
      </div>
    </Tooltip.Provider>
  );
}
