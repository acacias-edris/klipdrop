import * as Switch from "@radix-ui/react-switch";
import { ArrowRight, Camera, Check, Copy, Eye, EyeOff, Link2, RefreshCw, ShieldAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";

export interface PairDeviceModalProps {
  open: boolean;
  pairingCode: string;
  pairingExpiresAt?: number;
  remotePeerCount?: number;
  onRotateCode?: () => void;
  onNewRoom?: () => void;
  guestDropEnabled: boolean;
  onToggleGuestDrop: (enabled: boolean) => void;
  onClose: () => void;
  onCopyCode?: (code: string) => void;
  onCopyGuestLink?: (url: string) => void;
  qrMatrix?: readonly (readonly boolean[])[];
  guestLinkUrl?: string;
  onJoinRoom?: (roomCode: string) => void;
  onScanQr?: () => void | Promise<void>;
  scanningQr?: boolean;
}

const QR_MATRIX: readonly string[] = [
  "11111110101101111111",
  "10000010010001000001",
  "10111010110101011101",
  "10111010011001011101",
  "10111010101101011101",
  "10000010110001000001",
  "11111110101011111111",
  "00000000110100000000",
  "10110111001011011010",
  "01011001110100101101",
  "11001010101110100110",
  "00110101010011011001",
  "00000000101100101100",
  "11111110010110110011",
  "10000010110011001010",
  "10111010101100111101",
  "10111010010110100110",
  "10111010111001011001",
  "10000010010110101110",
  "11111110110010110101",
];

export function PairDeviceModal({
  open,
  pairingCode,
  remotePeerCount = 0,
  onRotateCode,
  onNewRoom,
  guestDropEnabled,
  onToggleGuestDrop,
  onClose,
  onCopyCode,
  onCopyGuestLink,
  qrMatrix,
  guestLinkUrl,
  onJoinRoom,
  onScanQr,
  scanningQr = false,
}: PairDeviceModalProps) {
  const [copiedCode, setCopiedCode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [joinInput, setJoinInput] = useState("");
  const [revealed, setRevealed] = useState(false);
  const prevRemoteCountRef = useRef(remotePeerCount);
  const handleNewRoom = onNewRoom ?? onRotateCode;

  useEffect(() => {
    if (!open) {
      setRevealed(false);
    }
  }, [open]);

  useEffect(() => {
    if (remotePeerCount > prevRemoteCountRef.current) {
      setRevealed(false);
    }
    prevRemoteCountRef.current = remotePeerCount;
  }, [remotePeerCount]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  const normalizedRoom = pairingCode.replace(/-/g, "");
  const guestUrl =
    guestLinkUrl ?? `https://klipdrop.app/?room=${normalizedRoom}&guest=1`;
  const activeQrRows: readonly (readonly boolean[])[] = qrMatrix
    ? qrMatrix
    : QR_MATRIX.map((row) => row.split("").map((cell) => cell === "1"));
  const qrSize = activeQrRows.length || 20;

  const handleJoinSubmit = (event: FormEvent) => {
    event.preventDefault();
    const cleaned = joinInput.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (cleaned.length === 6 && onJoinRoom) {
      onJoinRoom(cleaned);
      setJoinInput("");
      onClose();
    }
  };

  const copyText = async (value: string, kind: "code" | "link") => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      }
    } catch {
      // Clipboard write may fail if document lacks focus; keep feedback reliable.
    }

    if (kind === "code") {
      setCopiedCode(true);
      onCopyCode?.(value);
      window.setTimeout(() => setCopiedCode(false), 1200);
    } else {
      setCopiedLink(true);
      onCopyGuestLink?.(value);
      window.setTimeout(() => setCopiedLink(false), 1200);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-[var(--bg-canvas)]/75 p-4 select-none"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pair-device-title"
      onClick={onClose}
    >
      <div
        className="kd-shadow-floating max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] pb-3">
          <div>
            <h2
              id="pair-device-title"
              className="text-[16px] font-semibold text-[var(--text-primary)]"
            >
              Pair Device
            </h2>
            <p className="text-[12px] text-[var(--text-secondary)]">
              Scan QR or enter the 6-character session code
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close pair device modal"
            className="kd-focus-ring flex h-8 w-8 cursor-pointer items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] max-md:h-11 max-md:w-11"
          >
            <X className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 flex flex-col items-center gap-4">
          {revealed ? (
            <>
              <div className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4">
                <svg
                  viewBox={`0 0 ${qrSize} ${qrSize}`}
                  className="h-36 w-36 text-[var(--text-primary)]"
                  role="img"
                  aria-label={`QR pairing code ${pairingCode}`}
                >
                  {activeQrRows.map((row, y) =>
                    row.map((cell, x) =>
                      cell ? (
                        <rect
                          key={`${x}-${y}`}
                          x={x}
                          y={y}
                          width={0.92}
                          height={0.92}
                          rx={0.12}
                          fill="currentColor"
                        />
                      ) : null
                    )
                  )}
                </svg>
              </div>

              <div className="flex w-full flex-col items-center gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-3">
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                    Pairing Code
                  </span>
                  <span className="font-mono-data tabular-nums text-[12px] text-[var(--text-secondary)]">
                    Active session
                  </span>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  <span
                    translate="no"
                    className="select-text font-mono-data text-[28px] font-bold tracking-[0.25em] text-[var(--text-primary)]"
                  >
                    {pairingCode}
                  </span>
                  <button
                    type="button"
                    onClick={() => void copyText(pairingCode, "code")}
                    className="kd-focus-ring inline-flex min-h-[32px] cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] max-md:min-h-[44px]"
                  >
                    {copiedCode ? (
                      <>
                        <Check
                          className="h-3.5 w-3.5"
                          strokeWidth={1.75}
                          style={{ color: "var(--status-lan)" }}
                          aria-hidden="true"
                        />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                  {handleNewRoom ? (
                    <button
                      type="button"
                      onClick={handleNewRoom}
                      aria-label="New Room"
                      className="kd-focus-ring inline-flex min-h-[32px] cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] max-md:min-h-[44px]"
                    >
                      <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                      <span>New Room</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setRevealed(false)}
                    aria-label="Hide pairing code"
                    className="kd-focus-ring inline-flex min-h-[32px] cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] max-md:min-h-[44px]"
                  >
                    <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    <span>Hide</span>
                  </button>
                </div>
              </div>
            </>
          ) : (
            <div className="flex w-full flex-col items-center gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-4 py-5 text-center">
              <p className="text-[12px] text-[var(--text-secondary)]">
                Hidden to protect your session during screen sharing. Stays active across refreshes until you start a new room.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setRevealed(true)}
                  className="kd-btn-primary kd-focus-ring inline-flex min-h-[36px] cursor-pointer items-center gap-2 rounded-[8px] px-4 py-2 text-[12px] font-semibold kd-transition hover:opacity-90 max-md:min-h-[44px]"
                >
                  <Eye className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  <span>Reveal Pairing Code</span>
                </button>
                {handleNewRoom ? (
                  <button
                    type="button"
                    onClick={handleNewRoom}
                    className="kd-focus-ring inline-flex min-h-[36px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] font-medium text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] max-md:min-h-[44px]"
                  >
                    <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                    <span>New Room</span>
                  </button>
                ) : null}
              </div>
            </div>
          )}

          {onJoinRoom ? (
            <form
              onSubmit={handleJoinSubmit}
              className="flex w-full flex-col gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3"
            >
              <div className="flex w-full items-center gap-2">
                <label htmlFor="join-room-code" className="sr-only">
                  Enter 6-character code to join another device
                </label>
                <input
                  id="join-room-code"
                  type="text"
                  maxLength={7}
                  autoComplete="off"
                  spellCheck={false}
                  value={joinInput}
                  onChange={(event) => setJoinInput(event.target.value.toUpperCase())}
                  placeholder="Enter code (e.g. KLP-742)"
                  className="kd-focus-ring h-9 min-w-0 flex-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 font-mono-data text-[13px] tracking-[0.12em] text-[var(--text-primary)] placeholder:tracking-normal placeholder:font-sans-ui placeholder:text-[var(--text-muted)] max-md:h-11"
                />
                <button
                  type="submit"
                  disabled={joinInput.replace(/[^A-Za-z0-9]/g, "").length !== 6}
                  className="kd-btn-primary kd-focus-ring inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 rounded-[8px] px-3 text-[12px] font-semibold kd-transition disabled:cursor-not-allowed disabled:opacity-50 max-md:h-11"
                >
                  <span>Join</span>
                  <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
                </button>
              </div>
              {onScanQr ? (
                <button
                  type="button"
                  disabled={scanningQr}
                  onClick={() => void onScanQr()}
                  className="kd-focus-ring inline-flex min-h-[44px] w-full cursor-pointer items-center justify-center gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] font-semibold text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Camera
                    className="h-4 w-4 text-[var(--accent-primary)]"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span>{scanningQr ? "Scanning QR…" : "Scan QR"}</span>
                </button>
              ) : null}
            </form>
          ) : null}

          <div className="flex w-full flex-col gap-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 max-md:min-h-[44px]">
                <ShieldAlert
                  className="h-4 w-4 shrink-0 text-[var(--status-relay)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <div>
                  <label
                    htmlFor="guest-drop-switch"
                    className="cursor-pointer text-[14px] font-medium text-[var(--text-primary)]"
                  >
                    Guest Drop Link
                  </label>
                  <p className="text-[12px] text-[var(--text-secondary)]">
                    One-way file drop; hides your clipboard history
                  </p>
                </div>
              </div>

              <Switch.Root
                id="guest-drop-switch"
                checked={guestDropEnabled}
                onCheckedChange={onToggleGuestDrop}
                aria-label="Toggle Guest Drop Link"
                className="kd-focus-ring relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border p-0.5 kd-transition max-md:before:absolute max-md:before:-inset-x-1 max-md:before:-inset-y-2.5"
                style={{
                  borderColor: guestDropEnabled
                    ? "var(--accent-primary)"
                    : "var(--border-strong)",
                  backgroundColor: guestDropEnabled
                    ? "color-mix(in srgb, var(--accent-primary) 22%, var(--bg-elevated))"
                    : "var(--bg-surface)",
                }}
              >
                <Switch.Thumb
                  className="block h-4 w-4 rounded-full kd-transition"
                  style={{
                    backgroundColor: guestDropEnabled
                      ? "var(--accent-primary)"
                      : "var(--text-muted)",
                    transform: guestDropEnabled
                      ? "translateX(20px)"
                      : "translateX(0px)",
                  }}
                />
              </Switch.Root>
            </div>

            {guestDropEnabled ? (
              <div className="flex items-center justify-between gap-2 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Link2
                    className="h-3.5 w-3.5 shrink-0 text-[var(--accent-primary)]"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <span
                    translate="no"
                    className="select-text truncate font-mono-data text-[12px] text-[var(--text-secondary)]"
                  >
                    {guestUrl}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void copyText(guestUrl, "link")}
                  className="kd-focus-ring min-h-[30px] shrink-0 cursor-pointer rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[12px] font-medium text-[var(--text-primary)] kd-transition hover:border-[var(--border-strong)] max-md:min-h-[44px]"
                >
                  {copiedLink ? "Copied" : "Copy Link"}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
