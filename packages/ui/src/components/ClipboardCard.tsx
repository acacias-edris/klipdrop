import {
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Image as ImageIcon,
  KeyRound,
  Link2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { ClipboardItem, ClipboardKind, ConnectionPath } from "../types";

export interface ClipboardCardProps {
  item: ClipboardItem;
  onCopy?: (item: ClipboardItem) => void;
  onOpenUrl?: (url: string) => void;
  onRevealSensitive?: (itemId: string) => Promise<string | null> | string | null;
  disableBrowserClipboard?: boolean;
}

const KIND_LABELS: Record<ClipboardKind, string> = {
  text: "Text",
  url: "URL",
  otp: "OTP",
  image: "Image",
};

const PATH_COLOR_VARS: Record<ConnectionPath, string> = {
  local: "var(--text-secondary)",
  lan: "var(--status-lan)",
  p2p: "var(--status-p2p)",
  relay: "var(--status-relay)",
};

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.host.length > 0
    );
  } catch {
    return false;
  }
}

function KindIcon({ kind }: { kind: ClipboardKind }) {
  const cls = "size-3.5 shrink-0 text-[var(--text-secondary)]";
  switch (kind) {
    case "otp":
      return <KeyRound className={cls} strokeWidth={1.75} aria-hidden="true" />;
    case "url":
      return <Link2 className={cls} strokeWidth={1.75} aria-hidden="true" />;
    case "image":
      return <ImageIcon className={cls} strokeWidth={1.75} aria-hidden="true" />;
    case "text":
      return <FileText className={cls} strokeWidth={1.75} aria-hidden="true" />;
  }
}

export function ClipboardCard({
  item,
  onCopy,
  onOpenUrl,
  onRevealSensitive,
  disableBrowserClipboard = false,
}: ClipboardCardProps) {
  const [copied, setCopied] = useState(false);
  const [revealedText, setRevealedText] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const timerRef = useRef<number | null>(null);
  const isSensitive = Boolean(item.sensitive || item.masked);

  useEffect(() => {
    setRevealedText(null);
    setExpanded(false);
  }, [item.id]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const triggerCopy = async () => {
    if (!disableBrowserClipboard && !item.masked) {
      try {
        if (
          item.kind === "image" &&
          item.imagePreviewUrl &&
          typeof navigator !== "undefined" &&
          navigator.clipboard?.write &&
          typeof window.ClipboardItem !== "undefined"
        ) {
          const res = await fetch(item.imagePreviewUrl);
          const blob = await res.blob();
          const mime = blob.type && blob.type.startsWith("image/") ? blob.type : "image/png";
          await navigator.clipboard.write([new window.ClipboardItem({ [mime]: blob })]);
        } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(item.content);
        }
      } catch {
        // Clipboard API may require secure focus; still surface deterministic UI feedback.
      }
    }

    setCopied(true);
    onCopy?.(item);

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      setCopied(false);
    }, 1200);
  };

  const handleToggleReveal = async (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (revealedText !== null) {
      setRevealedText(null);
      return;
    }
    if (onRevealSensitive) {
      const fetched = await onRevealSensitive(item.id);
      if (fetched !== null && fetched !== undefined) {
        setRevealedText(fetched);
        return;
      }
    }
    if (item.content) {
      setRevealedText(item.content);
    }
  };

  const handleCardClick = () => {
    const selectedText =
      typeof window !== "undefined" ? window.getSelection()?.toString() : "";
    if (selectedText && selectedText.length > 0) {
      return;
    }
    void triggerCopy();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      void triggerCopy();
    }
  };

  const kindLabel = KIND_LABELS[item.kind];
  const dotColor = PATH_COLOR_VARS[item.sourcePath];
  const isCodeSnippet =
    item.kind === "text" &&
    (item.content.includes("\n") ||
      item.content.includes("const ") ||
      item.content.includes("=>") ||
      item.content.includes(";"));
  const lineCount = item.content.split("\n").length;
  const isLongText =
    item.kind === "text" &&
    !isSensitive &&
    (lineCount > 5 || item.content.length > 260);

  return (
    <article
      role="button"
      tabIndex={0}
      onClick={handleCardClick}
      onKeyDown={handleKeyDown}
      aria-label={`Copy ${kindLabel} from ${item.sourceDevice}`}
      className="kd-focus-ring group relative flex w-full cursor-pointer flex-col gap-2.5 rounded-[12px] border bg-[var(--bg-surface)] p-4 text-left kd-transition hover:border-[var(--border-strong)]"
      style={{
        borderColor: copied ? "var(--status-lan)" : "var(--border-subtle)",
        backgroundColor: copied
          ? "color-mix(in srgb, var(--status-lan) 8%, var(--bg-surface))"
          : "var(--bg-surface)",
      }}
    >
      <div className="flex items-center justify-between gap-2 select-none">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex h-6 items-center gap-1 rounded-[8px] bg-[var(--bg-elevated)] px-2 text-[12px] font-semibold text-[var(--text-primary)]">
            <KindIcon kind={item.kind} />
            <span>{kindLabel}</span>
          </span>

          <span className="inline-flex h-6 items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[12px] text-[var(--text-secondary)]">
            <span
              className="size-1.5 shrink-0 rounded-full"
              style={{ backgroundColor: dotColor }}
              aria-hidden="true"
            />
            <span>{item.sourceDevice}</span>
          </span>
        </div>

        <div className="flex items-center justify-end gap-2">
          {copied ? (
            <span
              className="inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-[12px] font-semibold kd-transition"
              style={{
                color: "var(--status-lan)",
                backgroundColor:
                  "color-mix(in srgb, var(--status-lan) 16%, var(--bg-elevated))",
              }}
            >
              <Check className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
              <span>Copied</span>
            </span>
          ) : (
            <div className="flex h-6 items-center gap-2">
              <span className="inline-flex h-5 items-center rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 text-[11px] font-medium text-[var(--text-secondary)] opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(pointer:coarse)]:opacity-100 [@media(hover:none)]:opacity-100">
                Copy
              </span>
              <span className="text-[12px] text-[var(--text-secondary)]">
                {item.relativeTime}
              </span>
            </div>
          )}
        </div>
      </div>

      {isSensitive ? (
        <div className="flex items-center justify-between gap-3 rounded-[8px] border-0 bg-[var(--bg-elevated)] px-3 py-2.5">
          <span
            translate="no"
            className="select-text font-mono-data text-[15px] font-semibold tracking-[0.18em] text-[var(--text-primary)]"
          >
            {revealedText !== null ? revealedText : "••••••"}
          </span>
          <div className="flex items-center gap-2">
            {(onRevealSensitive || item.content) ? (
              <button
                type="button"
                onClick={(event) => void handleToggleReveal(event)}
                aria-label={revealedText !== null ? "Hide sensitive text" : "Reveal sensitive text"}
                className="kd-focus-ring inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] max-md:h-11 max-md:w-11"
              >
                {revealedText !== null ? (
                  <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <Eye className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                )}
              </button>
            ) : null}
            <span className="select-none text-[12px] text-[var(--text-secondary)]">
              Copy
            </span>
          </div>
        </div>
      ) : item.kind === "otp" ? (
        <div className="flex items-center justify-between gap-3 rounded-[8px] border-0 bg-[var(--bg-elevated)] px-3 py-2.5">
          <span
            translate="no"
            className="select-text font-mono-data text-[15px] font-semibold tracking-[0.18em] text-[var(--text-primary)]"
          >
            {item.content}
          </span>
          <span className="select-none text-[12px] text-[var(--text-secondary)]">
            Copy
          </span>
        </div>
      ) : item.kind === "url" ? (
        <div className="flex items-center justify-between gap-3 rounded-[8px] border-0 bg-[var(--bg-elevated)] px-3 py-2.5">
          <p
            translate="no"
            className="min-w-0 flex-1 select-text truncate font-mono-data text-[14px] text-[var(--text-primary)]"
          >
            {item.content}
          </p>
          {isSafeHttpUrl(item.content) ? (
            <a
              href={item.content}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                event.stopPropagation();
                if (onOpenUrl) {
                  event.preventDefault();
                  onOpenUrl(item.content);
                }
              }}
              className="kd-focus-ring inline-flex min-h-[32px] shrink-0 select-none items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1 text-[12px] font-medium text-[var(--accent-primary)] kd-transition hover:border-[var(--border-strong)] max-md:min-h-[44px]"
            >
              <span>Open Link</span>
              <ExternalLink className="h-3 w-3" strokeWidth={1.75} aria-hidden="true" />
            </a>
          ) : null}
        </div>
      ) : item.kind === "image" ? (
        <div className="flex items-center gap-3 px-3 py-1">
          {item.imagePreviewUrl ? (
            <div className="shrink-0 overflow-hidden rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
              <img
                src={item.imagePreviewUrl}
                alt={item.imageCaption ?? item.content}
                width={96}
                height={64}
                className="h-16 w-24 rounded-[6px] object-cover"
              />
            </div>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="select-text truncate text-[14px] font-medium text-[var(--text-primary)]">
              {item.content}
            </p>
            {item.imageCaption ? (
              <p className="select-text truncate text-[12px] text-[var(--text-secondary)]">
                {item.imageCaption}
              </p>
            ) : null}
            {item.imageSizeLabel ? (
              <p className="select-text font-mono-data text-[12px] text-[var(--text-secondary)]">
                {item.imageSizeLabel}
              </p>
            ) : null}
          </div>
        </div>
      ) : isCodeSnippet ? (
        <div className="rounded-[8px] border-0 bg-[var(--bg-elevated)] px-3 py-2.5">
          <pre
            translate="no"
            className={`select-text font-mono-data text-[14px] leading-relaxed text-[var(--text-primary)] ${
              !expanded ? "line-clamp-5" : ""
            }`}
          >
            {item.content.split("\n").map((line, index) => (
              <span
                key={index}
                className="block whitespace-pre-wrap pl-[2ch] -indent-[2ch] [overflow-wrap:anywhere]"
              >
                {line}
              </span>
            ))}
          </pre>
          {isLongText ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setExpanded((prev) => !prev);
              }}
              className="kd-focus-ring mt-1.5 inline-flex cursor-pointer items-center text-[12px] font-medium text-[var(--accent-primary)] hover:underline max-md:min-h-[44px]"
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="rounded-[8px] border-0 bg-[var(--bg-elevated)] px-3 py-2.5">
          <p
            className={`select-text break-words text-[14px] font-normal text-[var(--text-primary)] ${
              !expanded ? "line-clamp-5" : ""
            }`}
          >
            {item.content}
          </p>
          {isLongText ? (
            <button
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setExpanded((prev) => !prev);
              }}
              className="kd-focus-ring mt-1.5 inline-flex cursor-pointer items-center text-[12px] font-medium text-[var(--accent-primary)] hover:underline max-md:min-h-[44px]"
            >
              {expanded ? "Show less" : "Show more"}
            </button>
          ) : null}
        </div>
      )}
    </article>
  );
}
