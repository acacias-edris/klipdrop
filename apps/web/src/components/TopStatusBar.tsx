import * as Switch from "@radix-ui/react-switch";
import { Moon, Plus, Radio, Sun } from "lucide-react";

export interface TopStatusBarProps {
  thisDeviceName: string;
  clipboardPaused: boolean;
  onToggleClipboardPaused: () => void;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onOpenPairModal: () => void;
}

export function TopStatusBar({
  thisDeviceName,
  clipboardPaused,
  onToggleClipboardPaused,
  theme,
  onToggleTheme,
  onOpenPairModal,
}: TopStatusBarProps) {
  return (
    <header className="sticky top-0 z-30 flex h-14 shrink-0 select-none items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 sm:px-4">
      <div className="flex min-w-0 items-center gap-2 sm:gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
            <Radio
              className="h-4 w-4 text-[var(--accent-primary)]"
              strokeWidth={1.75}
              aria-hidden="true"
            />
          </div>
          <h1
            translate="no"
            className="truncate text-[16px] font-semibold tracking-tight text-[var(--text-primary)]"
          >
            KlipDrop
          </h1>
        </div>

        <div className="hidden items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-0.5 sm:inline-flex lg:hidden">
          <span
            className="h-2 w-2 rounded-full bg-[var(--status-lan)]"
            aria-hidden="true"
          />
          <span className="truncate text-[12px] font-medium text-[var(--text-secondary)]">
            {thisDeviceName} (This Device)
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        <div className="flex h-11 min-w-11 shrink-0 items-center gap-1.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 sm:gap-2 sm:px-2.5 md:h-9">
          <Switch.Root
            id="clipboard-sync-switch"
            checked={!clipboardPaused}
            onCheckedChange={onToggleClipboardPaused}
            aria-label={
              clipboardPaused ? "Resume clipboard sync" : "Pause clipboard sync"
            }
            className="kd-focus-ring relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border p-0.5 kd-transition max-md:before:absolute max-md:before:-inset-x-1 max-md:before:-inset-y-3"
            style={{
              borderColor: clipboardPaused
                ? "var(--status-relay)"
                : "var(--status-lan)",
              backgroundColor: clipboardPaused
                ? "color-mix(in srgb, var(--status-relay) 18%, var(--bg-surface))"
                : "color-mix(in srgb, var(--status-lan) 18%, var(--bg-surface))",
            }}
          >
            <Switch.Thumb
              className="block h-3.5 w-3.5 rounded-full kd-transition"
              style={{
                backgroundColor: clipboardPaused
                  ? "var(--status-relay)"
                  : "var(--status-lan)",
                transform: clipboardPaused
                  ? "translateX(0px)"
                  : "translateX(16px)",
              }}
            />
          </Switch.Root>
          <label
            htmlFor="clipboard-sync-switch"
            className="inline-flex h-full cursor-pointer items-center text-[12px] font-medium"
            style={{
              color: clipboardPaused
                ? "var(--status-relay)"
                : "var(--text-secondary)",
            }}
          >
            <span className="hidden sm:inline">
              {clipboardPaused ? "Sync Paused" : "Sync Active"}
            </span>
            <span className="sm:hidden">
              {clipboardPaused ? "Paused" : "Sync"}
            </span>
          </label>
        </div>

        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
          title={`Switch to ${theme === "dark" ? "Paper Daylight" : "Obsidian Slate"}`}
          className="kd-focus-ring flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] md:size-9"
        >
          {theme === "dark" ? (
            <Sun className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          ) : (
            <Moon className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          )}
        </button>

        <button
          type="button"
          onClick={onOpenPairModal}
          aria-label="Pair Device"
          aria-keyshortcuts="P"
          title="Pair Device (P)"
          className="kd-btn-primary kd-focus-ring inline-flex size-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-[8px] text-[12px] font-semibold kd-transition hover:opacity-90 sm:w-auto sm:px-3 md:h-9"
        >
          <Plus className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          <span className="hidden sm:inline">Pair Device</span>
        </button>
      </div>
    </header>
  );
}
