import * as Switch from "@radix-ui/react-switch";
import { FolderOpen } from "lucide-react";

export interface RelayPolicyBarProps {
  directOnlyLargeFiles: boolean;
  onToggleDirectOnly: (enabled: boolean) => void;
  relayRemainingMb: number;
  relayCapMb: number;
  saveDirName: string | null;
  canPickDirectory: boolean;
  onPickSaveDirectory: () => void;
  onOpenSaveFolder?: () => void;
}

function formatSaveFolderLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/");
  const tildePath = normalized
    .replace(/^\/home\/[^/]+/, "~")
    .replace(/^\/Users\/[^/]+/, "~")
    .replace(/^[A-Za-z]:\/Users\/[^/]+/, "~");

  if (tildePath.length <= 28) {
    return tildePath;
  }
  const parts = tildePath.split("/").filter(Boolean);
  if (parts.length <= 2) {
    return `${tildePath.slice(0, 12)}…${tildePath.slice(-14)}`;
  }
  const first = tildePath.startsWith("~/") ? "~" : `/${parts[0] ?? ""}`;
  const last = parts[parts.length - 1] ?? tildePath;
  const candidate = `${first}/…/${last}`;
  return candidate.length <= 32 ? candidate : `…/${last.slice(-24)}`;
}

export function RelayPolicyBar({
  directOnlyLargeFiles,
  onToggleDirectOnly,
  relayRemainingMb,
  relayCapMb,
  saveDirName,
  canPickDirectory,
  onPickSaveDirectory,
  onOpenSaveFolder,
}: RelayPolicyBarProps) {
  return (
    <div className="flex flex-col gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 select-none">
      <div className="flex items-center justify-between gap-3 max-md:min-h-[44px]">
        <div className="min-w-0">
          <label
            htmlFor="direct-large-files-switch"
            className="block cursor-pointer text-[12px] font-medium text-[var(--text-primary)]"
          >
            Direct/LAN Only for Large Files
          </label>
          <p className="font-mono-data truncate text-[12px] text-[var(--text-secondary)]">
            {`>25 MB · Relay left: ${relayRemainingMb}/${relayCapMb} MB`}
          </p>
        </div>

        <Switch.Root
          id="direct-large-files-switch"
          checked={directOnlyLargeFiles}
          onCheckedChange={onToggleDirectOnly}
          aria-label="Direct or LAN only for large files over 25 MB"
          className="kd-focus-ring relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border p-0.5 kd-transition max-md:before:absolute max-md:before:-inset-x-1 max-md:before:-inset-y-2.5"
          style={{
            borderColor: directOnlyLargeFiles
              ? "var(--accent-primary)"
              : "var(--border-strong)",
            backgroundColor: directOnlyLargeFiles
              ? "color-mix(in srgb, var(--accent-primary) 22%, var(--bg-elevated))"
              : "var(--bg-elevated)",
          }}
        >
          <Switch.Thumb
            className="block h-4 w-4 rounded-full kd-transition"
            style={{
              backgroundColor: directOnlyLargeFiles
                ? "var(--accent-primary)"
                : "var(--text-muted)",
              transform: directOnlyLargeFiles
                ? "translateX(20px)"
                : "translateX(0px)",
            }}
          />
        </Switch.Root>
      </div>

      {canPickDirectory ? (
        <div className="hidden flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2 lg:flex">
          <span
            className="min-w-0 flex-1 truncate font-mono-data text-[12px] text-[var(--text-secondary)]"
            title={saveDirName ?? undefined}
          >
            {saveDirName
              ? `Save folder: ${formatSaveFolderLabel(saveDirName)}`
              : "Save mode: Browser download"}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            {onOpenSaveFolder && saveDirName ? (
              <button
                type="button"
                onClick={onOpenSaveFolder}
                className="kd-focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] max-md:min-h-[44px]"
              >
                <span>Open</span>
              </button>
            ) : null}
            <button
              type="button"
              onClick={onPickSaveDirectory}
              className="kd-focus-ring inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] max-md:min-h-[44px]"
            >
              <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              <span>{saveDirName ? "Change" : "Choose Folder"}</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
