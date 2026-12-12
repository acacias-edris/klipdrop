import {
  File,
  FileArchive,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  RotateCcw,
  X,
} from "lucide-react";
import type { DuplicatePolicy, TransferItem } from "../types";

export interface TransferRowProps {
  transfer: TransferItem;
  onChangePolicy?: (transferId: string, policy: DuplicatePolicy) => void;
  onCancel?: (transferId: string) => void;
  onResend?: (transferId: string) => void;
  onOpenInFolder?: (transferId: string) => void;
}

const POLICY_ORDER: DuplicatePolicy[] = ["skip", "rename", "overwrite"];

const POLICY_LABELS: Record<DuplicatePolicy, string> = {
  skip: "Skip",
  rename: "Rename",
  overwrite: "Overwrite",
};

function FileTypeIcon({ filename }: { filename: string }) {
  const lower = filename.toLowerCase();
  const cls = "h-4 w-4 text-[var(--text-secondary)] shrink-0";
  if (lower.endsWith(".jpg") || lower.endsWith(".png") || lower.endsWith(".webp")) {
    return <ImageIcon className={cls} strokeWidth={1.75} aria-hidden="true" />;
  }
  if (
    lower.endsWith(".zip") ||
    lower.endsWith(".tar.zst") ||
    lower.endsWith(".tar.gz")
  ) {
    return <FileArchive className={cls} strokeWidth={1.75} aria-hidden="true" />;
  }
  if (lower.endsWith(".txt") || lower.endsWith(".md") || lower.endsWith(".pdf")) {
    return <FileText className={cls} strokeWidth={1.75} aria-hidden="true" />;
  }
  return <File className={cls} strokeWidth={1.75} aria-hidden="true" />;
}

export function TransferRow({
  transfer,
  onChangePolicy,
  onCancel,
  onResend,
  onOpenInFolder,
}: TransferRowProps) {
  const isSkipped = transfer.status === "skipped";
  const isActive = transfer.status === "active";
  const isCompleted = transfer.status === "completed";
  const isFailed = transfer.status === "failed";

  const barColor = isFailed
    ? "var(--status-danger)"
    : isCompleted
      ? "var(--status-lan)"
      : "var(--accent-primary)";

  const cyclePolicy = () => {
    const idx = POLICY_ORDER.indexOf(transfer.policy);
    const next = POLICY_ORDER[(idx + 1) % POLICY_ORDER.length] ?? "rename";
    onChangePolicy?.(transfer.id, next);
  };

  return (
    <div className="group flex flex-col gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 kd-transition select-none">
      <div className="flex items-start gap-2.5">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
          <FileTypeIcon filename={transfer.filename} />
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-[120px] flex-1 truncate text-[14px] font-medium text-[var(--text-primary)]">
              {transfer.filename}
            </p>

            <div className="ml-auto flex shrink-0 items-center gap-2">
              {isSkipped ? (
                <>
                  {onResend ? (
                    <button
                      type="button"
                      onClick={() => onResend(transfer.id)}
                      className="kd-focus-ring inline-flex min-h-[28px] cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] sm:hidden sm:group-hover:inline-flex sm:group-focus-within:inline-flex [@media(pointer:coarse)]:inline-flex [@media(hover:none)]:inline-flex max-md:min-h-[44px]"
                    >
                      <RotateCcw
                        className="h-3 w-3"
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      <span>Resend</span>
                    </button>
                  ) : null}
                  <span className="inline-flex h-6 items-center whitespace-nowrap rounded-full bg-[var(--bg-elevated)] px-2.5 text-[12px] text-[var(--text-secondary)]">
                    Skipped · SHA-256 match
                  </span>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={cyclePolicy}
                    title="Duplicate collision policy (click to switch)"
                    className="kd-focus-ring inline-flex h-6 cursor-pointer items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] max-md:min-h-[44px]"
                  >
                    {POLICY_LABELS[transfer.policy]}
                  </button>

                  {isCompleted &&
                  transfer.direction === "receive" &&
                  transfer.savedPath &&
                  onOpenInFolder ? (
                    <button
                      type="button"
                      onClick={() => onOpenInFolder(transfer.id)}
                      title="Reveal in folder"
                      className="kd-focus-ring inline-flex h-6 cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] max-md:min-h-[44px]"
                    >
                      <FolderOpen className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
                      <span>Show</span>
                    </button>
                  ) : null}

                  {isActive && onCancel ? (
                    <button
                      type="button"
                      onClick={() => onCancel(transfer.id)}
                      aria-label={`Cancel ${transfer.filename}`}
                      title="Cancel transfer"
                      className="kd-focus-ring flex size-7 cursor-pointer items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--status-danger)] max-md:size-11"
                    >
                      <X className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  ) : null}
                </>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--text-secondary)]">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="font-mono-data shrink-0 whitespace-nowrap">
                {transfer.sizeLabel}
              </span>
              <span className="shrink-0">·</span>
              <span className="truncate">
                {transfer.direction === "send" ? "To" : "From"}{" "}
                {transfer.targetDevice}
              </span>
            </div>

            {!isSkipped ? (
              <span className="font-mono-data shrink-0 whitespace-nowrap font-medium text-[var(--text-secondary)]">
                {isFailed ? "Canceled" : transfer.speedMbpsLabel}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {!isSkipped ? (
        <div className="flex items-center gap-2.5">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--border-subtle)]">
            <div
              className="h-full rounded-full kd-transition"
              style={{
                width: `${Math.max(0, Math.min(100, transfer.progressPercent))}%`,
                backgroundColor: barColor,
              }}
            />
          </div>
          <span className="w-10 text-right font-mono-data text-[12px] text-[var(--text-secondary)]">
            {transfer.progressPercent}%
          </span>
        </div>
      ) : null}
    </div>
  );
}
