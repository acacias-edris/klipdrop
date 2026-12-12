import * as Switch from "@radix-ui/react-switch";
import { formatRoomCode } from "@klipdrop/protocol";
import {
  ArrowLeftRight,
  Clipboard,
  FileUp,
  Inbox,
  Radar,
  ShieldAlert,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import {
  ClipboardCard,
  DeviceCard,
  PairDeviceModal,
  TransferRow,
} from "@klipdrop/ui";
import type { PeerDevice } from "@klipdrop/ui";
import { RelayPolicyBar } from "./components/RelayPolicyBar";
import { ScratchpadComposer } from "./components/ScratchpadComposer";
import { TargetDeviceSelect } from "./components/TargetDeviceSelect";
import { TopStatusBar } from "./components/TopStatusBar";
import { TransferDropzone } from "./components/TransferDropzone";
import { useKlipDropEngine } from "./hooks/useKlipDropEngine";
import {
  base64PngToImageFile,
  consumePendingAndroidShares,
  getAndroidShizukuStatus,
  parseAndroidSharePayload,
  parseShizukuStatus,
  requestAndroidShizukuPermission,
  setAndroidShizukuAutoSync,
  type AndroidSharePayload,
  type ShizukuStatus,
} from "./services/android-share";
import {
  cancelBarcodeScan,
  parseScannedPairingPayload,
} from "./services/qr-scanner";
import { formatBytes } from "./services/transfer-engine";

declare global {
  interface Window {
    __klipdropHandleBack?: () => boolean;
  }
}

type MobileTab = "radar" | "scratchpad" | "transfers";

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  return (
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    target.isContentEditable
  );
}

export default function App() {
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [clipboardPaused, setClipboardPaused] = useState(false);
  const [pairModalOpen, setPairModalOpen] = useState(false);

  const engine = useKlipDropEngine(clipboardPaused, setClipboardPaused);
  const {
    isDesktop,
    isAndroid,
    transportReady,
    demoMode,
    guestModeActive,
    pairingCode,
    rotatePairingCode,
    qrMatrix,
    guestLinkUrl,
    guestDropEnabled,
    thisDeviceName,
    devices,
    clips,
    transfers,
    pendingOffers,
    targetDeviceId,
    setTargetDeviceId,
    directOnlyLargeFiles,
    relayRemainingMb,
    relayCapMb,
    saveDirName,
    copyReceivedImages,
    canPickDirectory,
    pendingFilesCount,
    handleToggleGuestDrop,
    handleJoinRoom,
    handleToggleTrust,
    handleFilesSelected: engineHandleFilesSelected,
    handlePickFiles,
    handleSendFilePaths,
    handleRespondFileOffer,
    pushTextClip,
    pushPastedImage,
    handleChangePolicy,
    handleCancelTransfer,
    handleResendTransfer,
    handleToggleDirectOnly,
    handleToggleCopyReceivedImages,
    handlePickSaveDirectory,
    handleOpenSaveFolder,
    handleOpenFileInFolder,
    handleOpenExternalUrl,
    handleCopyClipItem,
    handleRevealSensitiveItem,
  } = engine;

  const [draftClip, setDraftClip] = useState("");
  const [mobileTab, setMobileTab] = useState<MobileTab>(
    guestModeActive ? "transfers" : "scratchpad"
  );
  const [windowDragging, setWindowDragging] = useState(false);
  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const [scanningQr, setScanningQr] = useState(false);
  const [shizukuStatus, setShizukuStatus] = useState<ShizukuStatus | null>(() =>
    getAndroidShizukuStatus()
  );
  const dragDepthRef = useRef(0);
  const isScanningRef = useRef(false);
  const pairModalOpenRef = useRef(pairModalOpen);
  pairModalOpenRef.current = pairModalOpen;

  useEffect(() => {
    window.__klipdropHandleBack = () => {
      if (isScanningRef.current) {
        isScanningRef.current = false;
        void cancelBarcodeScan();
        return true;
      }
      if (pairModalOpenRef.current) {
        setPairModalOpen(false);
        return true;
      }
      return false;
    };
    return () => {
      delete window.__klipdropHandleBack;
    };
  }, []);

  const isMobileTauri =
    isDesktop &&
    (isAndroid ||
      (typeof navigator !== "undefined" &&
        /iPhone|iPad|iPod/i.test(navigator.userAgent)));

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const updateOffset = () => {
      const hiddenBottom = Math.max(
        0,
        Math.round(window.innerHeight - vv.height - vv.offsetTop)
      );
      setKeyboardOffset(hiddenBottom);
    };
    updateOffset();
    vv.addEventListener("resize", updateOffset);
    vv.addEventListener("scroll", updateOffset);
    return () => {
      vv.removeEventListener("resize", updateOffset);
      vv.removeEventListener("scroll", updateOffset);
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute(
        "content",
        theme === "dark" ? "#0B0D10" : "#F6F7F9"
      );
    }
  }, [theme]);

  const remoteDevices = devices.filter((d) => !d.isThisDevice);
  const targetDevice =
    remoteDevices.find((d) => d.id === targetDeviceId) ?? remoteDevices[0];

  const pendingAndroidSharesRef = useRef<AndroidSharePayload[]>([]);
  const targetDeviceRef = useRef(targetDevice);
  const transportReadyRef = useRef(transportReady);
  targetDeviceRef.current = targetDevice;
  transportReadyRef.current = transportReady;

  const dispatchAndroidShare = useCallback(
    (payload: AndroidSharePayload, target: PeerDevice) => {
      switch (payload.kind) {
        case "text": {
          if (pushTextClip(payload.text)) {
            toast("Sent shared text");
          }
          break;
        }
        case "image": {
          const imageFile = base64PngToImageFile(payload.base64Png);
          void pushPastedImage(imageFile);
          break;
        }
        case "files": {
          setMobileTab("transfers");
          void handleSendFilePaths(payload.paths, target)
            .then((sent) => {
              if (sent) {
                toast(
                  `Sending ${payload.paths.length} file${
                    payload.paths.length === 1 ? "" : "s"
                  } to ${target.name}`
                );
              }
            })
            .catch((err) => {
              const detail = err instanceof Error ? err.message : String(err);
              toast.error(`Failed to send shared files: ${detail}`);
            });
          break;
        }
      }
    },
    [handleSendFilePaths, pushPastedImage, pushTextClip]
  );

  const enqueueOrDispatchAndroidShare = useCallback(
    (rawPayload: unknown) => {
      const payload = parseAndroidSharePayload(rawPayload);
      if (!payload) return;
      const target = targetDeviceRef.current;
      if (transportReadyRef.current && target) {
        dispatchAndroidShare(payload, target);
      } else {
        pendingAndroidSharesRef.current.push(payload);
        toast("Queued for send — waiting for paired device...");
      }
    },
    [dispatchAndroidShare]
  );

  useEffect(() => {
    if (!isDesktop || !isAndroid || demoMode) return;
    const refreshStatus = () => {
      setShizukuStatus(getAndroidShizukuStatus());
    };
    refreshStatus();
    window.__klipdropOnShizukuStatusChanged = (raw: unknown) => {
      const parsed = parseShizukuStatus(raw);
      if (parsed) setShizukuStatus(parsed);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshStatus();
      }
    };
    window.addEventListener("focus", refreshStatus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      delete window.__klipdropOnShizukuStatusChanged;
      window.removeEventListener("focus", refreshStatus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [demoMode, isAndroid, isDesktop]);

  const handleToggleShizukuAutoSync = useCallback((checked: boolean) => {
    setAndroidShizukuAutoSync(checked);
    const updated = getAndroidShizukuStatus();
    if (updated) {
      setShizukuStatus(updated);
    }
  }, []);

  useEffect(() => {
    if (!isDesktop || !isAndroid) return;
    window.__klipdropOnAndroidShare = enqueueOrDispatchAndroidShare;
    return () => {
      delete window.__klipdropOnAndroidShare;
    };
  }, [enqueueOrDispatchAndroidShare, isAndroid, isDesktop]);

  useEffect(() => {
    if (!isDesktop || !isAndroid || !transportReady) return;
    const initialShares = consumePendingAndroidShares();
    for (const share of initialShares) {
      enqueueOrDispatchAndroidShare(share);
    }
  }, [enqueueOrDispatchAndroidShare, isAndroid, isDesktop, transportReady]);

  useEffect(() => {
    if (!transportReady || !targetDevice) return;
    if (pendingAndroidSharesRef.current.length === 0) return;
    const queued = pendingAndroidSharesRef.current.splice(0);
    for (const payload of queued) {
      dispatchAndroidShare(payload, targetDevice);
    }
  }, [dispatchAndroidShare, targetDevice, transportReady]);

  const handleFilesSelected = useCallback(
    (fileList: File[] | FileList) => {
      engineHandleFilesSelected(fileList, targetDevice);
    },
    [engineHandleFilesSelected, targetDevice]
  );

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            void pushPastedImage(file);
            return;
          }
        }
      }
    };

    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [pushPastedImage]);

  useEffect(() => {
    if (remoteDevices.length === 0) {
      dragDepthRef.current = 0;
      setWindowDragging(false);
      return;
    }

    const onDragEnter = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      dragDepthRef.current += 1;
      setWindowDragging(true);
    };

    const onDragOver = (event: DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
    };

    const onDragLeave = () => {
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setWindowDragging(false);
      }
    };

    const onDrop = (event: DragEvent) => {
      event.preventDefault();
      dragDepthRef.current = 0;
      setWindowDragging(false);
      if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
        handleFilesSelected(event.dataTransfer.files);
      }
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [handleFilesSelected, remoteDevices.length]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isEditableTarget(event.target)
      ) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === "p") {
        event.preventDefault();
        setPairModalOpen((prev) => !prev);
      } else if (key === "c" && !pairModalOpen && !guestModeActive && clips[0]) {
        event.preventDefault();
        const latest = clips[0];
        void handleCopyClipItem(latest)
          .then(() => toast(`Copied latest ${latest.kind.toUpperCase()} from ${latest.sourceDevice}`))
          .catch(() => toast.error("Clipboard item is no longer available"));
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clips, guestModeActive, handleCopyClipItem, pairModalOpen]);

  const handleSelectDevice = (device: PeerDevice) => {
    setTargetDeviceId(device.id);
  };

  const handleSendToDevice = (device: PeerDevice) => {
    setTargetDeviceId(device.id);
    setMobileTab("transfers");
    toast(`Target set to ${device.name}`);
  };

  const handleSendClipText = useCallback(
    (text: string): boolean => {
      if (remoteDevices.length === 0) return false;
      if (pushTextClip(text)) {
        toast("Sent clipboard item");
        return true;
      }
      return false;
    },
    [pushTextClip, remoteDevices.length]
  );

  const handleQuickPushEmptyMobile = useCallback(async () => {
    try {
      const text = await navigator.clipboard?.readText();
      if (text && text.trim()) {
        if (pushTextClip(text)) {
          toast("Sent clipboard contents");
        }
        return;
      }
    } catch {
      // Browser may block readText without explicit paste permission.
    }

    toast("Enter or paste text to send");
  }, [pushTextClip]);

  const handleScanQr = useCallback(async () => {
    if (!isMobileTauri || scanningQr) return;
    setScanningQr(true);
    try {
      const { checkPermissions, requestPermissions, scan, Format } = await import(
        "@tauri-apps/plugin-barcode-scanner"
      );

      let permission = await checkPermissions();
      if (permission !== "granted") {
        permission = await requestPermissions();
      }
      if (permission !== "granted") {
        toast.error(
          "Camera permission denied. Enable camera access in Settings to scan QR codes."
        );
        return;
      }

      isScanningRef.current = true;
      const result = await scan({
        windowed: false,
        formats: [Format.QRCode],
      });

      const parsed = parseScannedPairingPayload(result.content ?? "");
      if (!parsed) {
        toast.error("QR code does not contain a valid KlipDrop room code");
        return;
      }

      const { roomCode: scannedRoom, fp, guest } = parsed;
      if (handleJoinRoom(scannedRoom, { guest, fp, silent: true })) {
        setPairModalOpen(false);
        toast.success(
          guest
            ? `Joined guest room ${formatRoomCode(scannedRoom)}`
            : `Joined room ${formatRoomCode(scannedRoom)}`
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!isScanningRef.current || /cancel/i.test(message)) {
        return;
      }
      toast.error(`QR scan failed: ${message}`);
    } finally {
      isScanningRef.current = false;
      setScanningQr(false);
    }
  }, [handleJoinRoom, isMobileTauri, scanningQr]);

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <a
        href="#main-workspace"
        className="kd-focus-ring sr-only fixed top-2 left-2 z-50 rounded-[8px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)] focus:not-sr-only"
      >
        Skip to workspace
      </a>

      <TopStatusBar
        thisDeviceName={thisDeviceName}
        clipboardPaused={clipboardPaused}
        onToggleClipboardPaused={() => {
          setClipboardPaused((prev) => {
            const next = !prev;
            toast(next ? "Clipboard sync paused" : "Clipboard sync resumed");
            return next;
          });
        }}
        theme={theme}
        onToggleTheme={() =>
          setTheme((prev) => (prev === "dark" ? "light" : "dark"))
        }
        onOpenPairModal={() => setPairModalOpen(true)}
      />

      <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden lg:grid lg:grid-cols-[260px_minmax(0,1fr)_minmax(360px,420px)] lg:overflow-hidden">
        {/* Desktop (>=1024px) 260px Device Radar Sidebar & Mobile Radar Tab */}
        <aside
          aria-label="Device Radar"
          className={`${
            mobileTab === "radar" ? "flex" : "hidden"
          } min-h-0 flex-1 select-none flex-col overflow-x-hidden overflow-y-auto border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4 lg:flex lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-b-0`}
        >
          <div className="mb-2 flex h-8 items-center justify-between">
            <h2 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
              Device Radar
            </h2>
            <span className="font-mono-data tabular-nums rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[12px] text-[var(--text-secondary)]">
              {remoteDevices.length}
            </span>
          </div>

          <div className="flex flex-col gap-3 sm:grid sm:grid-cols-2 sm:gap-3 lg:flex lg:flex-col">
            {devices.map((device) => (
              <DeviceCard
                key={device.id}
                device={device}
                selected={!device.isThisDevice && device.id === targetDevice?.id}
                onSelect={handleSelectDevice}
                onToggleTrust={handleToggleTrust}
                onSendFile={handleSendToDevice}
              />
            ))}

            {remoteDevices.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-[12px] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-center">
                <Radar
                  className="h-5 w-5 text-[var(--text-secondary)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <p className="text-[14px] font-medium text-[var(--text-primary)]">
                  Waiting for peers
                </p>
                <p className="text-[12px] text-[var(--text-secondary)]">
                  <span className="lg:hidden">
                    Tap + to reveal a temporary pairing code.
                  </span>
                  <span className="hidden lg:inline">
                    Click Pair Device (+) to reveal a temporary pairing code.
                  </span>
                </p>
              </div>
            ) : null}
          </div>
        </aside>

        {/* Main Structural Split Panes: Live Scratchpad | File Transfers */}
        <main id="main-workspace" className="contents">
          {/* Live Scratchpad Pane */}
          <section
            aria-label="Live Scratchpad"
            className={`${
              mobileTab === "scratchpad" ? "flex" : "hidden"
            } min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto border-[var(--border-subtle)] p-4 lg:flex lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-b-0`}
          >
            <div className="mb-2 flex h-8 select-none items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="text-[12px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                  Live Scratchpad
                </h2>
                {clipboardPaused ? (
                  <span
                    className="rounded-full border border-[var(--border-subtle)] px-2 py-0.5 text-[12px] font-medium"
                    style={{
                      color: "var(--status-relay)",
                      backgroundColor:
                        "color-mix(in srgb, var(--status-relay) 12%, var(--bg-elevated))",
                    }}
                  >
                    Paused
                  </span>
                ) : null}
              </div>

              {!isAndroid ? (
                <span className="hidden items-center gap-1.5 text-[12px] text-[var(--text-secondary)] lg:inline-flex [@media(pointer:coarse)]:hidden">
                  <kbd className="inline-flex h-5 items-center rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 font-mono-data text-[12px] text-[var(--text-muted)]">
                    C
                  </kbd>
                  <span>Copy latest</span>
                </span>
              ) : null}
            </div>

            {guestModeActive ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-[12px] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center">
                <ShieldAlert
                  className="h-5 w-5 text-[var(--status-relay)]"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <p className="text-[14px] font-medium text-[var(--text-primary)]">
                  Guest Drop Mode Active
                </p>
                <p className="text-[12px] text-[var(--text-secondary)]">
                  Host clipboard history is hidden. Use File Transfers to send files one-way.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                <ScratchpadComposer
                  variant="desktop"
                  value={draftClip}
                  onChange={setDraftClip}
                  onSubmitText={handleSendClipText}
                  disabled={remoteDevices.length === 0}
                  clipboardPaused={clipboardPaused}
                  onPausedBlocked={() => toast("Clipboard sync is paused")}
                />

                {isDesktop && isAndroid && !demoMode ? (
                  <div className="space-y-2">
                    <div className="flex min-h-[44px] items-center justify-between gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 select-none">
                      <div className="min-w-0">
                        <label
                          htmlFor="copy-received-images-switch"
                          className="block cursor-pointer text-[12px] font-medium text-[var(--text-primary)]"
                        >
                          Copy received images to clipboard
                        </label>
                        <p className="text-[11px] text-[var(--text-secondary)]">
                          Lets Gboard paste received screenshots directly
                        </p>
                      </div>

                      <Switch.Root
                        id="copy-received-images-switch"
                        checked={copyReceivedImages}
                        onCheckedChange={handleToggleCopyReceivedImages}
                        aria-label="Copy received images to clipboard"
                        className="kd-focus-ring relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border p-0.5 kd-transition before:absolute before:-inset-x-1 before:-inset-y-2.5"
                        style={{
                          borderColor: copyReceivedImages
                            ? "var(--accent-primary)"
                            : "var(--border-strong)",
                          backgroundColor: copyReceivedImages
                            ? "color-mix(in srgb, var(--accent-primary) 22%, var(--bg-elevated))"
                            : "var(--bg-elevated)",
                        }}
                      >
                        <Switch.Thumb
                          className="block h-4 w-4 rounded-full kd-transition"
                          style={{
                            backgroundColor: copyReceivedImages
                              ? "var(--accent-primary)"
                              : "var(--text-muted)",
                            transform: copyReceivedImages
                              ? "translateX(20px)"
                              : "translateX(0px)",
                          }}
                        />
                      </Switch.Root>
                    </div>

                    {(() => {
                      const state = shizukuStatus?.state ?? "unavailable";
                      const canToggle = state !== "unavailable" && state !== "not_running";
                      const isChecked =
                        state === "active" ||
                        (canToggle && Boolean(shizukuStatus?.enabled));
                      const statusMeta: Record<
                        NonNullable<ShizukuStatus["state"]>,
                        { label: string; color: string; hint: string }
                      > = {
                        active: {
                          label: "Active",
                          color: "var(--status-lan)",
                          hint: "Auto-syncing non-sensitive clips in background",
                        },
                        ready: {
                          label: "Ready",
                          color: "var(--accent-primary)",
                          hint: "Toggle on to auto-sync Android clipboard to paired devices",
                        },
                        permission_required: {
                          label: "Grant Permission",
                          color: "var(--status-relay)",
                          hint: "Approve KlipDrop in Shizuku to enable background sync",
                        },
                        not_running: {
                          label: "Shizuku not running",
                          color: "var(--status-relay)",
                          hint: "Start Shizuku after reboot — 1-Tap push remains available",
                        },
                        unavailable: {
                          label: "Install Shizuku",
                          color: "var(--text-muted)",
                          hint: "Optional 0-tap background sync — 1-Tap push remains available",
                        },
                      };
                      const meta = statusMeta[state];

                      return (
                        <div className="flex min-h-[44px] items-center justify-between gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 select-none">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <label
                                htmlFor="shizuku-auto-sync-switch"
                                className="cursor-pointer text-[12px] font-medium text-[var(--text-primary)]"
                              >
                                0-Tap Auto-Sync (Shizuku)
                              </label>
                              {state === "permission_required" ? (
                                <button
                                  type="button"
                                  onClick={() => requestAndroidShizukuPermission()}
                                  className="kd-focus-ring relative inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-2.5 text-[10px] font-semibold kd-transition before:absolute before:-inset-x-1 before:-inset-y-2 hover:opacity-90"
                                  style={{
                                    borderColor: meta.color,
                                    color: meta.color,
                                    backgroundColor:
                                      "color-mix(in srgb, var(--status-relay) 12%, var(--bg-elevated))",
                                  }}
                                >
                                  <span
                                    className="h-1.5 w-1.5 rounded-full"
                                    style={{ backgroundColor: meta.color }}
                                    aria-hidden="true"
                                  />
                                  {meta.label}
                                </button>
                              ) : (
                                <span
                                  className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
                                  style={{
                                    borderColor:
                                      state === "unavailable"
                                        ? "var(--border-subtle)"
                                        : meta.color,
                                    color: meta.color,
                                    backgroundColor: "var(--bg-elevated)",
                                  }}
                                >
                                  <span
                                    className="h-1.5 w-1.5 rounded-full"
                                    style={{ backgroundColor: meta.color }}
                                    aria-hidden="true"
                                  />
                                  {meta.label}
                                </span>
                              )}
                            </div>
                            <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
                              {meta.hint}
                            </p>
                          </div>

                          <Switch.Root
                            id="shizuku-auto-sync-switch"
                            checked={isChecked}
                            disabled={!canToggle}
                            onCheckedChange={handleToggleShizukuAutoSync}
                            aria-label="0-Tap Auto-Sync (Shizuku)"
                            className="kd-focus-ring relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border p-0.5 kd-transition before:absolute before:-inset-x-1 before:-inset-y-2.5 disabled:cursor-not-allowed disabled:opacity-50"
                            style={{
                              borderColor: isChecked
                                ? "var(--accent-primary)"
                                : "var(--border-strong)",
                              backgroundColor: isChecked
                                ? "color-mix(in srgb, var(--accent-primary) 22%, var(--bg-elevated))"
                                : "var(--bg-elevated)",
                            }}
                          >
                            <Switch.Thumb
                              className="block h-4 w-4 rounded-full kd-transition"
                              style={{
                                backgroundColor: isChecked
                                  ? "var(--accent-primary)"
                                  : "var(--text-muted)",
                                transform: isChecked
                                  ? "translateX(20px)"
                                  : "translateX(0px)",
                              }}
                            />
                          </Switch.Root>
                        </div>
                      );
                    })()}
                  </div>
                ) : null}

                {clips.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-[12px] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center">
                    <Clipboard
                      className="h-5 w-5 text-[var(--text-secondary)]"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <p className="text-[14px] font-medium text-[var(--text-primary)]">
                      Scratchpad is empty
                    </p>
                    <p className="text-[12px] text-[var(--text-secondary)]">
                      <span className="lg:hidden">
                        Copy text on any paired device, or use the composer below to send.
                      </span>
                      <span className="hidden lg:inline">
                        Copy text on any paired device, push above, or paste a screenshot.
                      </span>
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {clips.map((clip) => (
                      <ClipboardCard
                        key={clip.id}
                        item={clip}
                        disableBrowserClipboard={isDesktop}
                        onRevealSensitive={handleRevealSensitiveItem}
                        onCopy={(item) => {
                          void handleCopyClipItem(item)
                            .then(() => toast(`Copied ${item.kind.toUpperCase()} to clipboard`))
                            .catch(() => toast.error("Clipboard item is no longer available"));
                        }}
                        onOpenUrl={isDesktop ? handleOpenExternalUrl : undefined}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* File Transfer Queue Pane */}
          <section
            aria-label="File Transfers"
            className={`${
              mobileTab === "transfers" ? "flex" : "hidden"
            } min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto p-4 lg:flex lg:min-h-0 lg:overflow-y-auto`}
          >
            <div className="mb-2 flex h-8 select-none items-center justify-between gap-2">
              <h2 className="shrink-0 text-[12px] font-semibold uppercase tracking-wider text-[var(--text-secondary)]">
                File Transfers
              </h2>
              <TargetDeviceSelect
                devices={remoteDevices}
                value={targetDevice?.id ?? ""}
                onValueChange={setTargetDeviceId}
              />
            </div>

            <div className="flex flex-col gap-3">
              <TransferDropzone
                targetDeviceName={targetDevice?.name ?? "Paired Device"}
                disabled={remoteDevices.length === 0}
                isAndroid={isAndroid}
                onFilesSelected={handleFilesSelected}
                onPickFiles={
                  isDesktop ? () => handlePickFiles(targetDevice) : undefined
                }
              />

              {pendingOffers.map((offer) => (
                <div
                  key={`${offer.peerId}-${offer.transferId}`}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 select-none"
                >
                  <div className="min-w-[140px] flex-1">
                    <p className="truncate text-[14px] font-medium text-[var(--text-primary)]">
                      {offer.relPath}
                    </p>
                    <p className="font-mono-data truncate text-[12px] text-[var(--text-secondary)]">
                      {`${formatBytes(offer.size)} · From ${offer.deviceName}${offer.isGuest ? " (Guest)" : ""}`}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleRespondFileOffer(offer, false)}
                      className="kd-focus-ring inline-flex h-8 cursor-pointer items-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 text-[12px] font-medium text-[var(--text-secondary)] kd-transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] max-md:min-h-[44px]"
                    >
                      Decline
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRespondFileOffer(offer, true)}
                      className="kd-btn-primary kd-focus-ring inline-flex h-8 cursor-pointer items-center rounded-[8px] px-3 text-[12px] font-semibold kd-transition hover:opacity-90 max-md:min-h-[44px]"
                    >
                      Accept
                    </button>
                  </div>
                </div>
              ))}

              {pendingFilesCount > 0 ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-center gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px] text-[var(--text-secondary)] select-none"
                >
                  <span
                    className="size-2 shrink-0 rounded-full"
                    style={{ backgroundColor: "var(--status-relay)" }}
                    aria-hidden="true"
                  />
                  <span>
                    Waiting for reconnect to send {pendingFilesCount} file
                    {pendingFilesCount === 1 ? "" : "s"}...
                  </span>
                </div>
              ) : null}

              {!demoMode ? (
                <RelayPolicyBar
                  directOnlyLargeFiles={directOnlyLargeFiles}
                  onToggleDirectOnly={handleToggleDirectOnly}
                  relayRemainingMb={relayRemainingMb}
                  relayCapMb={relayCapMb}
                  saveDirName={saveDirName}
                  canPickDirectory={canPickDirectory}
                  onPickSaveDirectory={() => void handlePickSaveDirectory()}
                  onOpenSaveFolder={
                    isDesktop && !isAndroid ? () => handleOpenSaveFolder() : undefined
                  }
                />
              ) : null}

              {transfers.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-[12px] border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center">
                  <Inbox
                    className="h-5 w-5 text-[var(--text-secondary)]"
                    strokeWidth={1.75}
                    aria-hidden="true"
                  />
                  <p className="text-[14px] font-medium text-[var(--text-primary)]">
                    No active transfers
                  </p>
                  {remoteDevices.length > 0 ? (
                    <p className="text-[12px] text-[var(--text-secondary)]">
                      {isAndroid ? (
                        "Tap the upload card above to pick files and start streaming."
                      ) : (
                        <>
                          <span className="lg:hidden">
                            Tap the upload card above to pick files and start streaming.
                          </span>
                          <span className="hidden lg:inline">
                            Drop files anywhere in this window to start streaming.
                          </span>
                        </>
                      )}
                    </p>
                  ) : null}
                </div>
              ) : (
                <div className="flex flex-col gap-3">
                  {transfers.map((transfer) => (
                    <TransferRow
                      key={transfer.id}
                      transfer={transfer}
                      onChangePolicy={handleChangePolicy}
                      onCancel={handleCancelTransfer}
                      onResend={handleResendTransfer}
                      onOpenInFolder={
                        isDesktop && !isAndroid ? handleOpenFileInFolder : undefined
                      }
                    />
                  ))}
                </div>
              )}
            </div>
          </section>
        </main>
      </div>

      {/* Mobile (<768px): Sticky quick-send bar */}
      {!guestModeActive ? (
        <ScratchpadComposer
          variant="mobile"
          value={draftClip}
          onChange={setDraftClip}
          onSubmitText={handleSendClipText}
          onEmptySubmit={handleQuickPushEmptyMobile}
          disabled={remoteDevices.length === 0}
          clipboardPaused={clipboardPaused}
          onPausedBlocked={() => toast("Clipboard sync is paused")}
          remoteDeviceCount={remoteDevices.length}
          keyboardOffset={keyboardOffset}
        />
      ) : null}

      {/* Mobile (<1024px): Clean 60px portrait / 48px landscape bottom navigation with safe-area inset */}
      <nav
        aria-label="Mobile navigation"
        className="box-content grid h-[60px] shrink-0 select-none grid-cols-3 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] pb-[env(safe-area-inset-bottom)] lg:hidden [@media(max-height:500px)]:h-12"
      >
        {(
          [
            { id: "radar", label: "Radar", Icon: Radar },
            { id: "scratchpad", label: "Scratchpad", Icon: Clipboard },
            { id: "transfers", label: "Transfers", Icon: ArrowLeftRight },
          ] as const
        ).map(({ id, label, Icon }) => {
          const active = mobileTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setMobileTab(id)}
              aria-current={active ? "page" : undefined}
              className="kd-focus-ring flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-1 text-[12px] font-medium kd-transition"
              style={{
                color: active
                  ? "var(--accent-primary)"
                  : "var(--text-secondary)",
              }}
            >
              <Icon className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      {/* Full-Window Drag-Over Overlay */}
      {windowDragging ? (
        <div
          aria-live="polite"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--bg-canvas)]/85 p-6 select-none"
        >
          <div className="kd-dropzone-active flex w-full max-w-lg flex-col items-center gap-3 rounded-[12px] border-2 border-dashed bg-[var(--bg-surface)] p-10 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)]">
              <FileUp
                className="h-6 w-6 text-[var(--accent-primary)]"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            </div>
            <p className="text-[16px] font-semibold text-[var(--text-primary)]">
              Drop files to send to {targetDevice?.name ?? "paired device"}
            </p>
            <p className="text-[12px] text-[var(--text-secondary)]">
              Release to queue over direct encrypted transfer
            </p>
          </div>
        </div>
      ) : null}

      {/* Floating Pair Device Modal */}
      <PairDeviceModal
        open={pairModalOpen}
        pairingCode={pairingCode}
        remotePeerCount={remoteDevices.length}
        onNewRoom={demoMode || guestModeActive ? undefined : rotatePairingCode}
        qrMatrix={demoMode ? undefined : qrMatrix}
        guestLinkUrl={demoMode ? undefined : guestLinkUrl}
        guestDropEnabled={guestDropEnabled}
        onToggleGuestDrop={handleToggleGuestDrop}
        onJoinRoom={demoMode ? undefined : handleJoinRoom}
        onScanQr={!demoMode && isMobileTauri ? handleScanQr : undefined}
        scanningQr={scanningQr}
        onClose={() => setPairModalOpen(false)}
        onCopyCode={(code) => toast(`Copied code ${code}`)}
        onCopyGuestLink={() => toast("Copied Guest Drop Link")}
      />

      {/* Sonner Toast Container */}
      <Toaster
        position="bottom-right"
        mobileOffset={{ bottom: 132 }}
        theme={theme}
        toastOptions={{
          style: {
            background: "var(--bg-elevated)",
            border: "1px solid var(--border-subtle)",
            color: "var(--text-primary)",
            boxShadow: "var(--shadow-floating)",
            fontFamily: "var(--font-sans)",
            fontSize: "12px",
          },
        }}
      />
    </div>
  );
}
