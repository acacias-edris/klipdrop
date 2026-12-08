import {
  RELAY_DAILY_LIMIT_MB,
  formatRoomCode,
  generateRoomCode,
  isValidRoomCode,
  normalizeRoomCode,
  safeRandomUUID,
  type ControlMessage,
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
import {
  detectLocalDeviceMeta,
  getOrCreateIdentity,
  setPeerTrusted,
  type LocalIdentity,
} from "../services/identity";
import { buildQrMatrix } from "../services/qr";
import {
  getDirectOnlyLargeFiles,
  getRelayRemainingMb,
  setDirectOnlyLargeFiles,
} from "../services/relay-budget";
import { RtcManager } from "../services/rtc-manager";
import { sha256TextHex } from "../services/sha256";
import { formatBytes, TransferEngine } from "../services/transfer-engine";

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
  try {
    const url = new URL(window.location.href);
    if (normalizeRoomCode(url.searchParams.get("room") ?? "") !== code) {
      url.searchParams.set("room", code);
      window.history.replaceState({}, "", url.toString());
    }
  } catch {
    // Ignore history API errors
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
  if (demoMode) {
    return { demoMode, guestParam, initialRoom: "KLP742" };
  }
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

export function useKlipDropEngine(clipboardPaused: boolean) {
  const initial = useMemo(parseInitialParams, []);
  const { demoMode, guestParam } = initial;

  const [roomCode, setRoomCode] = useState(initial.initialRoom);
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
        path: "lan",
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
  const [targetDeviceId, setTargetDeviceId] = useState(() =>
    demoMode ? "dev-pixel-9" : ""
  );

  const [directOnlyLargeFiles, setDirectOnlyState] = useState(getDirectOnlyLargeFiles);
  const [relayRemainingMb, setRelayRemainingMb] = useState(() =>
    getRelayRemainingMb(RELAY_DAILY_LIMIT_MB)
  );
  const [relayCapMb, setRelayCapMb] = useState(RELAY_DAILY_LIMIT_MB);
  const [saveDirName, setSaveDirName] = useState<string | null>(null);
  const [pendingFilesCount, setPendingFilesCount] = useState(0);
  const [hasRemoteHistory, setHasRemoteHistory] = useState(false);

  const rtcRef = useRef<RtcManager | null>(null);
  const engineRef = useRef<TransferEngine | null>(null);
  const identityRef = useRef<LocalIdentity | null>(null);
  const lastTargetPeerIdRef = useRef<string>("");
  const pausedRef = useRef(clipboardPaused);
  const guestActiveRef = useRef(guestModeActive);
  pausedRef.current = clipboardPaused;
  guestActiveRef.current = guestModeActive;
  if (targetDeviceId) {
    lastTargetPeerIdRef.current = targetDeviceId;
  }

  useEffect(() => {
    if (demoMode) return;
    persistActiveRoom(roomCode);
    let disposed = false;

    const boot = async () => {
      const identity = await getOrCreateIdentity(guestParam);
      if (disposed) return;
      identityRef.current = identity;
      setLocalPublicKey(identity.publicKeyB64Url);
      setThisDeviceName(identity.deviceName);

      const upsertTransfer = (item: TransferItem) => {
        setTransfers((prev) => {
          const idx = prev.findIndex((tx) => tx.id === item.id);
          if (idx === -1) return [item, ...prev];
          const next = [...prev];
          next[idx] = item;
          return next;
        });
      };

      let engine: TransferEngine;
      const rtc = new RtcManager(identity, {
        onPeersChanged: (nextPeers) => {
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
        onPeerChannelsReady: (peerId) => {
          engine.flushPendingFiles(peerId);
        },
        onControlMessage: (fromPeerId, meta, path, _trusted, msg: ControlMessage) => {
          if (msg.type === "guest_drop_mode") {
            if (msg.enabled && !msg.clipboardVisible) {
              setGuestModeActive(true);
              setClips([]);
            }
            return;
          }
          if (msg.type === "clipboard_item") {
            if (pausedRef.current || guestActiveRef.current) return;
            if (msg.kind === "image") {
              engine.handleControlMessage(fromPeerId, meta.deviceName, path, msg);
              return;
            }
            const nextClip: ClipboardItem = {
              id: msg.itemId,
              kind: msg.kind,
              content: msg.text ?? "",
              sourceDevice: meta.deviceName,
              sourcePath: path,
              relativeTime: "Just now",
              sensitive: msg.sensitive,
            };
            setClips((prev) => [nextClip, ...prev]);
            return;
          }
          engine.handleControlMessage(fromPeerId, meta.deviceName, path, msg);
        },
        onDataFrame: (fromPeerId, frame) => {
          engine.handleDataFrame(fromPeerId, frame);
        },
        onNotice: (message) => toast(message),
        onRelayBudgetChanged: (remaining, cap) => {
          setRelayRemainingMb(remaining);
          setRelayCapMb(cap);
        },
      });

      engine = new TransferEngine(rtc, {
        onTransferUpsert: upsertTransfer,
        onInlineImageReceived: (_fromPeerId, deviceName, path, blob) => {
          if (pausedRef.current || guestActiveRef.current) return;
          const previewUrl = URL.createObjectURL(blob);
          const imgClip: ClipboardItem = {
            id: `clip-img-${Date.now()}`,
            kind: "image",
            content: `screenshot_${new Date().toISOString().slice(11, 19).replace(/:/g, "")}.png`,
            imageCaption: `From ${deviceName}`,
            imageSizeLabel: formatBytes(blob.size),
            imagePreviewUrl: previewUrl,
            sourceDevice: deviceName,
            sourcePath: path,
            relativeTime: "Just now",
          };
          setClips((prev) => [imgClip, ...prev]);
        },
        onPendingQueueChanged: (count) => {
          setPendingFilesCount(count);
        },
        onError: (message) => toast.error(message),
        onNotice: (message) => toast(message),
      });

      rtcRef.current = rtc;
      engineRef.current = engine;
      await rtc.connect(roomCode, guestParam);
    };

    void boot().catch((err) => {
      console.error("Failed to initialize KlipDrop room:", err);
      const detail = err instanceof Error ? err.message : String(err);
      toast.error(`Connection failed: ${detail}`);
    });
    return () => {
      disposed = true;
      rtcRef.current?.disconnect();
      rtcRef.current = null;
      engineRef.current = null;
    };
  }, [demoMode, guestParam, roomCode]);

  const handleToggleGuestDrop = useCallback(
    (enabled: boolean) => {
      setGuestDropEnabled(enabled);
      rtcRef.current?.setHostGuestDropEnabled(enabled);
    },
    []
  );

  const handleJoinRoom = useCallback((nextCode: string) => {
    const clean = normalizeRoomCode(nextCode);
    if (!isValidRoomCode(clean)) {
      toast("Enter a valid 6-character pairing code");
      return;
    }
    persistActiveRoom(clean);
    setRoomCode(clean);
    toast(`Joining room ${formatRoomCode(clean)}…`);
  }, []);

  const handleToggleTrust = useCallback(
    (deviceId: string) => {
      setDevices((prev) =>
        prev.map((d) => {
          if (d.id !== deviceId) return d;
          const nextTrusted = !d.trusted;
          if (!demoMode) {
            setPeerTrusted(d.id, d.id, d.name, nextTrusted);
            rtcRef.current?.updatePeerTrust(d.id, nextTrusted);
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
      const engine = engineRef.current;
      if (!engine) {
        toast.error("Transfer engine is still initializing");
        return;
      }
      void engine.sendFiles(peerId, files).catch((err) => {
        console.error("Failed to send files:", err);
        const detail = err instanceof Error ? err.message : String(err);
        toast.error(`File send failed: ${detail}`);
      });
    },
    [demoMode, hasRemoteHistory]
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
      const itemId = safeRandomUUID();
      const nextClip: ClipboardItem = {
        id: itemId,
        kind,
        content: trimmed,
        sourceDevice: thisDeviceName,
        sourcePath: "lan",
        relativeTime: "Just now",
        sensitive: kind === "otp",
      };
      setClips((prev) => [nextClip, ...prev]);

      if (!demoMode && rtcRef.current) {
        const byteLength = new TextEncoder().encode(trimmed).byteLength;
        rtcRef.current.broadcastControl(
          {
            type: "clipboard_item",
            itemId,
            kind,
            mime: "text/plain",
            text: trimmed,
            imageTransferId: null,
            byteLength,
            sha256: sha256TextHex(trimmed),
            sensitive: kind === "otp",
            createdAt: Date.now(),
          },
          true
        );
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
      const nextClip: ClipboardItem = {
        id: safeRandomUUID(),
        kind: "image",
        content: file.name || "pasted_screenshot.png",
        imageCaption: "Pasted screenshot",
        imageSizeLabel: formatBytes(file.size),
        imagePreviewUrl: previewUrl,
        sourceDevice: thisDeviceName,
        sourcePath: "lan",
        relativeTime: "Just now",
      };
      setClips((prev) => [nextClip, ...prev]);
      if (!demoMode && engineRef.current) {
        const sent = await engineRef.current.sendInlineImage(file, mime);
        toast(sent > 0 ? `Synced screenshot to ${sent} peer(s)` : "Added screenshot to scratchpad");
      } else {
        toast("Added screenshot to scratchpad");
      }
    },
    [clipboardPaused, demoMode, guestModeActive, thisDeviceName]
  );

  const handleChangePolicy = useCallback((transferId: string, policy: DuplicatePolicy) => {
    engineRef.current?.updatePolicyForTransfer(transferId, policy);
    engineRef.current?.setDefaultPolicy(policy);
    setTransfers((prev) =>
      prev.map((tx) => (tx.id === transferId ? { ...tx, policy } : tx))
    );
  }, []);

  const handleCancelTransfer = useCallback(
    (transferId: string) => {
      engineRef.current?.cancelTransfer(transferId);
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
    toast(
      enabled
        ? "Direct/LAN Only enabled for files >25 MB"
        : "Encrypted Relay allowed for large files"
    );
  }, []);

  const canPickDirectory =
    typeof window !== "undefined" && "showDirectoryPicker" in window;

  const handlePickSaveDirectory = useCallback(async () => {
    if (!canPickDirectory) return;
    try {
      const picker = (
        window as unknown as {
          showDirectoryPicker: () => Promise<FileSystemDirectoryHandle>;
        }
      ).showDirectoryPicker;
      const dir = await picker();
      engineRef.current?.setSaveDirectory(dir);
      setSaveDirName(dir.name);
      toast(`Streaming incoming files directly to ${dir.name}`);
    } catch {
      // User dismissed directory picker
    }
  }, [canPickDirectory]);

  const appOrigin =
    (import.meta.env.VITE_APP_URL as string | undefined)?.trim().replace(/\/+$/, "") ||
    (typeof window !== "undefined" ? window.location.origin : "https://klipdrop.app");

  const pairingUrl = localPublicKey
    ? `${appOrigin}/?room=${roomCode}&fp=${encodeURIComponent(localPublicKey)}`
    : `${appOrigin}/?room=${roomCode}`;
  const guestLinkUrl = `${appOrigin}/?room=${roomCode}&guest=1`;
  const qrMatrix = useMemo(() => buildQrMatrix(pairingUrl), [pairingUrl]);

  return {
    demoMode,
    guestModeActive,
    roomCode,
    pairingCode: formatRoomCode(roomCode),
    qrMatrix,
    guestLinkUrl,
    guestDropEnabled,
    thisDeviceName,
    devices,
    clips,
    transfers,
    targetDeviceId,
    setTargetDeviceId,
    directOnlyLargeFiles,
    relayRemainingMb,
    relayCapMb,
    saveDirName,
    canPickDirectory,
    pendingFilesCount,
    hasRemoteHistory,
    handleToggleGuestDrop,
    handleJoinRoom,
    handleToggleTrust,
    handleFilesSelected,
    pushTextClip,
    pushPastedImage,
    handleChangePolicy,
    handleCancelTransfer,
    handleResendTransfer,
    handleToggleDirectOnly,
    handlePickSaveDirectory,
  };
}
