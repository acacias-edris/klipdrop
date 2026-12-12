import {
  RELAY_DAILY_LIMIT_MB,
  formatRoomCode,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
  safeRandomUUID,
} from "@klipdrop/protocol";
import type {
  ClipboardItem,
  ClipboardKind,
  DuplicatePolicy,
  PeerDevice,
  TransferItem,
} from "@klipdrop/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  INITIAL_CLIPS,
  INITIAL_DEVICES,
  INITIAL_TRANSFERS,
} from "../data/mockWorkspace";
import { detectLocalDeviceMeta } from "../services/identity";
import {
  getDirectOnlyLargeFiles,
  getRelayRemainingMb,
  setDirectOnlyLargeFiles,
} from "../services/relay-budget";
import { buildQrMatrix } from "../services/qr";
import { formatBytes } from "../services/transfer-engine";
import {
  createTransportAdapter,
  isTauriRuntime,
  type PendingFileOffer,
  type TransportAdapter,
} from "../services/transport";

export function detectClipKind(value: string): ClipboardKind {
  const trimmed = value.trim();
  if (/^\d{4,8}$/.test(trimmed)) return "otp";
  if (/^https?:\/\/\S+$/i.test(trimmed)) return "url";
  return "text";
}

const SESSION_ROOM_KEY = "klipdrop_active_room";

function persistActiveRoom(code: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(SESSION_ROOM_KEY, code);
  } catch {
    // Ignore storage errors in restricted browsing contexts
  }
  if (!isTauriRuntime()) {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get("room") !== code) {
        url.searchParams.set("room", code);
        const nextUrl = `${url.pathname}${url.search}${url.hash}`;
        window.history.replaceState(null, "", nextUrl);
      }
    } catch {
      // Ignore history API errors
    }
  }
}

function parseInitialParams(): {
  demoMode: boolean;
  guestParam: boolean;
  initialRoom: string;
} {
  if (typeof window === "undefined") {
    return { demoMode: false, guestParam: false, initialRoom: "KLP742" };
  }
  const params = new URLSearchParams(window.location.search);
  const demoMode = params.get("demo") === "1";
  const guestParam = params.get("guest") === "1";
  const rawRoom = normalizeRoomCode(params.get("room") ?? "");
  if (isValidRoomCode(rawRoom)) {
    return { demoMode, guestParam, initialRoom: rawRoom };
  }
  if (!demoMode) {
    try {
      const savedRoom = normalizeRoomCode(
        window.sessionStorage.getItem(SESSION_ROOM_KEY) ?? ""
      );
      if (isValidRoomCode(savedRoom)) {
        return { demoMode, guestParam, initialRoom: savedRoom };
      }
    } catch {
      // Ignore storage errors
    }
    return { demoMode, guestParam, initialRoom: generateRoomCode() };
  }
  return { demoMode, guestParam, initialRoom: "KLP742" };
}

export function useKlipDropEngine(
  clipboardPaused: boolean,
  onSyncClipboardPaused?: (paused: boolean) => void
) {
  const initial = useMemo(parseInitialParams, []);
  const { demoMode, guestParam } = initial;
  const isDesktop = isTauriRuntime();

  const [roomCode, setRoomCode] = useState(initial.initialRoom);
  const [joinedAsGuest, setJoinedAsGuest] = useState(guestParam);
  const [guestModeActive, setGuestModeActive] = useState(guestParam);
  const [guestDropEnabled, setGuestDropEnabled] = useState(false);
  const [localPublicKey, setLocalPublicKey] = useState("");
  const [thisDeviceName, setThisDeviceName] = useState(() =>
    demoMode ? "Mint-Laptop" : detectLocalDeviceMeta().deviceName
  );

  const [devices, setDevices] = useState<PeerDevice[]>(() => {
    if (demoMode) return INITIAL_DEVICES;
    const meta = detectLocalDeviceMeta();
    return [
      {
        id: "local-pending",
        name: guestParam ? `${meta.deviceName} (Guest)` : meta.deviceName,
        os: meta.os,
        path: "local",
        isThisDevice: true,
        trusted: true,
      },
    ];
  });
  const [clips, setClips] = useState<ClipboardItem[]>(() =>
    demoMode ? INITIAL_CLIPS : []
  );
  const [transfers, setTransfers] = useState<TransferItem[]>(() =>
    demoMode ? INITIAL_TRANSFERS : []
  );
  const [pendingOffers, setPendingOffers] = useState<PendingFileOffer[]>([]);
  const [targetDeviceId, setTargetDeviceId] = useState(() =>
    demoMode ? "dev-pixel-9" : ""
  );

  const [directOnlyLargeFiles, setDirectOnlyState] = useState(getDirectOnlyLargeFiles);
  const [relayRemainingMb, setRelayRemainingMb] = useState(() =>
    getRelayRemainingMb(RELAY_DAILY_LIMIT_MB)
  );
  const [relayCapMb, setRelayCapMb] = useState(RELAY_DAILY_LIMIT_MB);
  const [saveDirName, setSaveDirName] = useState<string | null>(null);
  const [copyReceivedImages, setCopyReceivedImagesState] = useState(true);
  const [transportReady, setTransportReady] = useState(demoMode);
  const [pendingFilesCount, setPendingFilesCount] = useState(0);
  const [hasRemoteHistory, setHasRemoteHistory] = useState(false);

  const transportRef = useRef<TransportAdapter | null>(null);
  const demoSensitiveRef = useRef<Map<string, { text: string; expiresAt: number }>>(new Map());
  const lastTargetPeerIdRef = useRef<string>("");
  const pausedRef = useRef(clipboardPaused);
  const guestActiveRef = useRef(guestModeActive);
  const hostGuestDropRef = useRef(guestDropEnabled);
  const syncPausedCbRef = useRef(onSyncClipboardPaused);
  pausedRef.current = clipboardPaused;
  guestActiveRef.current = guestModeActive;
  hostGuestDropRef.current = guestDropEnabled;
  syncPausedCbRef.current = onSyncClipboardPaused;

  if (targetDeviceId) {
    lastTargetPeerIdRef.current = targetDeviceId;
    if (transportRef.current && "setTargetPeerId" in transportRef.current) {
      (
        transportRef.current as TransportAdapter & {
          setTargetPeerId: (id: string) => void;
        }
      ).setTargetPeerId(targetDeviceId);
    }
  }

  useEffect(() => {
    void transportRef.current?.setClipboardPaused(clipboardPaused);
  }, [clipboardPaused]);

  useEffect(() => {
    const hasExpiring = clips.some((c) => c.sensitive || c.expiresAt !== undefined);
    if (!hasExpiring) return;
    const timer = window.setInterval(() => {
      const now = Date.now();
      for (const [id, entry] of demoSensitiveRef.current.entries()) {
        if (entry.expiresAt <= now) {
          demoSensitiveRef.current.delete(id);
        }
      }
      setClips((prev) =>
        prev.filter((c) => c.expiresAt === undefined || c.expiresAt > now)
      );
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [clips]);

  useEffect(() => {
    if (demoMode) return;
    persistActiveRoom(roomCode);
    let disposed = false;

    const boot = async () => {
      const adapter = await createTransportAdapter(
        {
          onIdentityReady: (identity) => {
            if (disposed) return;
            setLocalPublicKey(identity.publicKeyB64Url);
            setThisDeviceName(identity.deviceName);
          },
          onRoomReady: (nextCode) => {
            if (disposed) return;
            const clean = normalizeRoomCode(nextCode);
            if (!isValidRoomCode(clean)) return;
            persistActiveRoom(clean);
            setRoomCode((prev) => (prev === clean ? prev : clean));
          },
          onPeersChanged: (nextPeers) => {
            if (disposed) return;
            setDevices(nextPeers);
            const firstRemote = nextPeers.find((p) => !p.isThisDevice);
            if (firstRemote) {
              setHasRemoteHistory(true);
            }
            setTargetDeviceId((prev) => {
              if (prev && nextPeers.some((p) => !p.isThisDevice && p.id === prev)) {
                return prev;
              }
              return firstRemote?.id ?? "";
            });
          },
          onClipboardItem: (item) => {
            if (disposed || pausedRef.current || guestActiveRef.current) return;
            setClips((prev) => [item, ...prev]);
          },
          onTransferUpsert: (item, savedPath) => {
            if (disposed) return;
            const merged: TransferItem = savedPath ? { ...item, savedPath } : item;
            setTransfers((prev) => {
              const idx = prev.findIndex((tx) => tx.id === merged.id);
              if (idx === -1) return [merged, ...prev];
              const next = [...prev];
              next[idx] = merged;
              return next;
            });
          },
          onFileOfferReceived: (offer) => {
            if (disposed) return;
            setPendingOffers((prev) => {
              if (
                prev.some(
                  (o) =>
                    o.peerId === offer.peerId &&
                    o.transferId === offer.transferId
                )
              ) {
                return prev;
              }
              return [offer, ...prev];
            });
          },
          onGuestDropModeUpdated: (enabled, clipboardVisible) => {
            if (disposed) return;
            if (enabled && !clipboardVisible) {
              setGuestModeActive(true);
              setClips([]);
            }
          },
          onRelayBudgetChanged: (remaining, cap) => {
            if (disposed) return;
            setRelayRemainingMb(remaining);
            setRelayCapMb(cap);
          },
          onPendingQueueChanged: (count) => {
            if (disposed) return;
            setPendingFilesCount(count);
          },
          onDownloadDirChanged: (dirPath) => {
            if (disposed) return;
            setSaveDirName(dirPath);
          },
          onClipboardPausedChanged: (paused) => {
            if (disposed) return;
            syncPausedCbRef.current?.(paused);
          },
          onCopyReceivedImagesChanged: (enabled) => {
            if (disposed) return;
            setCopyReceivedImagesState(enabled);
          },
          onNotice: (message) => toast(message),
          onError: (message) => toast.error(message),
        },
        pausedRef.current
      );

      if (disposed) {
        await adapter.disconnect();
        return;
      }

      transportRef.current = adapter;
      if (!joinedAsGuest && hostGuestDropRef.current) {
        await adapter.setHostGuestDropEnabled(true);
      }
      await adapter.start(roomCode, joinedAsGuest);
      if (!disposed) {
        setTransportReady(true);
      }
    };

    void boot().catch((err) => {
      console.error("Failed to initialize KlipDrop room:", err);
      const detail = err instanceof Error ? err.message : String(err);
      toast.error(`Connection failed: ${detail}`);
    });

    return () => {
      disposed = true;
      setTransportReady(false);
      const current = transportRef.current;
      transportRef.current = null;
      void current?.disconnect();
    };
  }, [demoMode, joinedAsGuest, roomCode]);

  const rotatePairingCode = useCallback(() => {
    if (demoMode || guestModeActive) return;
    const nextRoom = generateRoomCode();
    persistActiveRoom(nextRoom);
    setRoomCode(nextRoom);
    toast(`Started new room ${formatRoomCode(nextRoom)}`);
  }, [demoMode, guestModeActive]);

  const handleToggleGuestDrop = useCallback(
    (enabled: boolean) => {
      hostGuestDropRef.current = enabled;
      setGuestDropEnabled(enabled);
      if (demoMode || guestModeActive) return;
      // Rotate to a dedicated temporary guest room code (and away from it when disabled)
      const nextRoom = generateRoomCode();
      persistActiveRoom(nextRoom);
      setRoomCode(nextRoom);
      void transportRef.current?.setHostGuestDropEnabled(enabled);
    },
    [demoMode, guestModeActive]
  );

  const handleJoinRoom = useCallback(
    (nextCode: string, options?: { guest?: boolean; fp?: string; silent?: boolean }) => {
      const clean = normalizeRoomCode(nextCode);
      if (!isValidRoomCode(clean)) {
        toast("Enter a valid 6-character pairing code");
        return false;
      }
      const nextGuest = Boolean(options?.guest);
      setJoinedAsGuest(nextGuest);
      setGuestModeActive(nextGuest);
      if (nextGuest) {
        setClips([]);
      }
      if (options?.fp) {
        // Optional peer fingerprint hint parsed from pairing QR URL
        lastTargetPeerIdRef.current = "";
      }
      persistActiveRoom(clean);
      setRoomCode(clean);
      if (!options?.silent) {
        toast(
          nextGuest
            ? `Joining guest room ${formatRoomCode(clean)}…`
            : `Joining room ${formatRoomCode(clean)}…`
        );
      }
      return true;
    },
    []
  );

  const handleToggleTrust = useCallback(
    (deviceId: string) => {
      setDevices((prev) =>
        prev.map((d) => {
          if (d.id !== deviceId || d.isGuest) return d;
          const nextTrusted = !d.trusted;
          if (!demoMode) {
            void transportRef.current?.setDeviceTrusted(d.id, d.name, nextTrusted);
          }
          toast(
            nextTrusted
              ? `${d.name} marked Trusted`
              : `${d.name} set to Ask before saving`
          );
          return { ...d, trusted: nextTrusted };
        })
      );
    },
    [demoMode]
  );

  const handleFilesSelected = useCallback(
    (fileList: File[] | FileList, targetDevice: PeerDevice | undefined) => {
      const files = Array.from(fileList);
      if (files.length === 0) return;

      if (demoMode) {
        if (!targetDevice) {
          toast("Pair a device before sending files");
          return;
        }
        const incoming: TransferItem[] = files.map((file, idx) => ({
          id: `tx-${Date.now()}-${idx}`,
          filename: file.name,
          sizeLabel: formatBytes(file.size),
          speedMbpsLabel: "52.4 MB/s",
          progressPercent: 12,
          status: "active",
          policy: "rename",
          targetDevice: targetDevice.name,
          direction: "send",
        }));
        setTransfers((prev) => [...incoming, ...prev]);
        toast(
          `Queued ${incoming.length} file${incoming.length > 1 ? "s" : ""} for ${targetDevice.name}`
        );
        return;
      }

      if (!targetDevice && !hasRemoteHistory) {
        toast("Pair a device before sending files");
        return;
      }
      const peerId =
        targetDevice?.id || lastTargetPeerIdRef.current || "__next_open__";
      const adapter = transportRef.current;
      if (!adapter) {
        toast.error("Transfer engine is still initializing");
        return;
      }
      void adapter.sendFiles(peerId, files).catch((err) => {
        console.error("Failed to send files:", err);
        const detail = err instanceof Error ? err.message : String(err);
        toast.error(`File send failed: ${detail}`);
      });
    },
    [demoMode, hasRemoteHistory]
  );

  const handlePickFiles = useCallback(
    (targetDevice: PeerDevice | undefined) => {
      if (demoMode) return;
      if (!targetDevice) {
        toast("Pair a device before sending files");
        return;
      }
      const adapter = transportRef.current;
      if (!adapter?.pickAndSendFiles) return;
      void adapter.pickAndSendFiles(targetDevice.id).catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        toast.error(`File send failed: ${detail}`);
      });
    },
    [demoMode]
  );

  const handleSendFilePaths = useCallback(
    async (paths: string[], targetDevice: PeerDevice | undefined): Promise<boolean> => {
      if (demoMode || paths.length === 0 || !targetDevice) return false;
      const adapter = transportRef.current;
      if (!adapter?.sendFilePaths) return false;
      await adapter.sendFilePaths(targetDevice.id, paths);
      return true;
    },
    [demoMode]
  );

  const handleRespondFileOffer = useCallback(
    (offer: PendingFileOffer, accept: boolean) => {
      setPendingOffers((prev) =>
        prev.filter(
          (o) => !(o.peerId === offer.peerId && o.transferId === offer.transferId)
        )
      );
      void transportRef.current
        ?.respondFileOffer?.(offer.peerId, offer.transferId, accept)
        ?.catch((err) => {
          const detail = err instanceof Error ? err.message : String(err);
          toast.error(`Offer response failed: ${detail}`);
        });
    },
    []
  );

  const pushTextClip = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      if (clipboardPaused) {
        toast("Clipboard sync is paused");
        return false;
      }
      if (guestModeActive) {
        toast("Guest Drop mode hides clipboard sync");
        return false;
      }

      const kind = detectClipKind(trimmed);
      const isSensitive = kind === "otp";
      const itemId = safeRandomUUID();
      const expiresAt = isSensitive ? Date.now() + 60_000 : undefined;
      if (isSensitive && demoMode) {
        demoSensitiveRef.current.set(itemId, {
          text: trimmed,
          expiresAt: expiresAt ?? Date.now() + 60_000,
        });
      }
      const nextClip: ClipboardItem = {
        id: itemId,
        kind,
        content: isSensitive ? "" : trimmed,
        sourceDevice: thisDeviceName,
        sourcePath: "local",
        relativeTime: "Just now",
        sensitive: isSensitive,
        masked: isSensitive,
        expiresAt,
      };
      setClips((prev) => [nextClip, ...prev]);

      if (!demoMode && transportRef.current) {
        void transportRef.current
          .sendTextClip(trimmed, kind, isSensitive, itemId)
          .catch((err) => {
            const detail = err instanceof Error ? err.message : String(err);
            toast.error(`Clipboard send failed: ${detail}`);
          });
      }
      return true;
    },
    [clipboardPaused, demoMode, guestModeActive, thisDeviceName]
  );

  const pushPastedImage = useCallback(
    async (file: File) => {
      if (clipboardPaused || guestModeActive) return;
      const mime = file.type || "image/png";
      const previewUrl = URL.createObjectURL(file);
      const itemId = safeRandomUUID();
      const nextClip: ClipboardItem = {
        id: itemId,
        kind: "image",
        content: file.name || "pasted_screenshot.png",
        imageCaption: "Pasted screenshot",
        imageSizeLabel: formatBytes(file.size),
        imagePreviewUrl: previewUrl,
        sourceDevice: thisDeviceName,
        sourcePath: "local",
        relativeTime: "Just now",
      };
      setClips((prev) => [nextClip, ...prev]);
      if (!demoMode && transportRef.current) {
        const sent = await transportRef.current.sendImageClip(file, mime, itemId);
        toast(
          sent > 0
            ? `Synced screenshot to ${sent} peer(s)`
            : "Added screenshot to scratchpad"
        );
      } else {
        toast("Added screenshot to scratchpad");
      }
    },
    [clipboardPaused, demoMode, guestModeActive, thisDeviceName]
  );

  const handleChangePolicy = useCallback(
    (transferId: string, policy: DuplicatePolicy) => {
      void transportRef.current?.updateTransferPolicy(transferId, policy);
      void transportRef.current?.setDefaultPolicy(policy);
      setTransfers((prev) =>
        prev.map((tx) => (tx.id === transferId ? { ...tx, policy } : tx))
      );
    },
    []
  );

  const handleCancelTransfer = useCallback(
    (transferId: string) => {
      void transportRef.current?.cancelTransfer(transferId);
      const target = transfers.find((tx) => tx.id === transferId);
      setTransfers((prev) => prev.filter((tx) => tx.id !== transferId));
      if (target) toast(`Canceled ${target.filename}`);
    },
    [transfers]
  );

  const handleResendTransfer = useCallback((transferId: string) => {
    setTransfers((prev) =>
      prev.map((tx) =>
        tx.id === transferId
          ? {
              ...tx,
              status: "active",
              progressPercent: 18,
              speedMbpsLabel: "58.2 MB/s",
              policy: "overwrite",
            }
          : tx
      )
    );
    toast("Resending with Overwrite policy");
  }, []);

  const handleToggleDirectOnly = useCallback((enabled: boolean) => {
    setDirectOnlyState(enabled);
    setDirectOnlyLargeFiles(enabled);
    void transportRef.current?.setDirectOnlyLargeFiles(enabled);
    toast(
      enabled
        ? "Direct/LAN Only enabled for files >25 MB"
        : "Encrypted Relay allowed for large files"
    );
  }, []);

  const handleToggleCopyReceivedImages = useCallback((enabled: boolean) => {
    setCopyReceivedImagesState(enabled);
    void transportRef.current?.setCopyReceivedImages?.(enabled);
    toast(
      enabled
        ? "Received images will copy to clipboard"
        : "Received images won't copy to clipboard"
    );
  }, []);

  const localOs = devices.find((d) => d.isThisDevice)?.os;
  const isAndroid =
    localOs === "android" ||
    (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent));

  const canPickDirectory =
    !isAndroid &&
    (isDesktop ||
      (typeof window !== "undefined" && "showDirectoryPicker" in window));

  const handlePickSaveDirectory = useCallback(async () => {
    const picked = await transportRef.current?.pickSaveDirectory();
    if (picked) {
      setSaveDirName(picked);
      toast(`Saving incoming files directly to ${picked}`);
    }
  }, []);

  const handleOpenSaveFolder = useCallback(() => {
    void transportRef.current?.openSaveFolder?.()?.catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      toast.error(`Could not open folder: ${detail}`);
    });
  }, []);

  const handleOpenFileInFolder = useCallback((uiTransferId: string) => {
    void transportRef.current?.openFileInFolder?.(uiTransferId)?.catch((err) => {
      const detail = err instanceof Error ? err.message : String(err);
      toast.error(`Could not reveal file: ${detail}`);
    });
  }, []);

  const handleCopyClipItem = useCallback(
    async (item: ClipboardItem) => {
      if (isDesktop && transportRef.current?.copyItem) {
        await transportRef.current.copyItem(item.id);
        return;
      }
      if (item.masked) {
        if (transportRef.current?.copyItem) {
          await transportRef.current.copyItem(item.id);
          return;
        }
        const secret = demoSensitiveRef.current.get(item.id)?.text ?? item.content;
        if (secret && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(secret);
        }
        return;
      }
      if (item.content && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(item.content).catch(() => {});
      }
    },
    [isDesktop]
  );

  const handleRevealSensitiveItem = useCallback(
    async (itemId: string): Promise<string | null> => {
      if (demoMode) {
        return demoSensitiveRef.current.get(itemId)?.text ?? null;
      }
      if (transportRef.current?.revealSensitiveItem) {
        return transportRef.current.revealSensitiveItem(itemId);
      }
      return null;
    },
    [demoMode]
  );

  const handleOpenExternalUrl = useCallback((url: string) => {
    if (transportRef.current?.openExternalUrl) {
      void transportRef.current.openExternalUrl(url).catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        toast.error(`Could not open link: ${detail}`);
      });
    } else {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }, []);

  const appOrigin =
    (import.meta.env.VITE_APP_URL as string | undefined)?.trim().replace(/\/+$/, "") ||
    (!isDesktop && typeof window !== "undefined"
      ? window.location.origin
      : "https://klipdrop.app");

  const pairingUrl = localPublicKey
    ? `${appOrigin}/?room=${roomCode}&fp=${encodeURIComponent(localPublicKey)}`
    : `${appOrigin}/?room=${roomCode}`;
  const guestLinkUrl = `${appOrigin}/?room=${roomCode}&guest=1`;
  const qrMatrix = useMemo(() => buildQrMatrix(pairingUrl), [pairingUrl]);

  return {
    isDesktop,
    isAndroid,
    transportReady,
    demoMode,
    guestModeActive,
    roomCode,
    pairingCode: formatRoomCode(roomCode),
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
    hasRemoteHistory,
    handleToggleGuestDrop,
    handleJoinRoom,
    handleToggleTrust,
    handleFilesSelected,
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
  };
}
