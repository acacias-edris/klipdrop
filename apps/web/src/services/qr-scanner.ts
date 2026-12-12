import { isValidRoomCode, normalizeRoomCode } from "@klipdrop/protocol";

export interface ParsedPairingQr {
  roomCode: string;
  fp?: string;
  guest: boolean;
}

export function parseScannedPairingPayload(raw: string): ParsedPairingQr | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (
    trimmed.includes("://") ||
    trimmed.startsWith("?") ||
    /[?&]room=/i.test(trimmed)
  ) {
    try {
      const url = trimmed.startsWith("?")
        ? new URL(trimmed, "https://klipdrop.app")
        : trimmed.includes("://")
          ? new URL(trimmed)
          : new URL(
              trimmed.startsWith("/") ? trimmed : `/${trimmed}`,
              "https://klipdrop.app"
            );

      const room = normalizeRoomCode(url.searchParams.get("room") ?? "");
      if (isValidRoomCode(room)) {
        const fp = url.searchParams.get("fp")?.trim() || undefined;
        const guestParam = url.searchParams.get("guest");
        const guest = guestParam === "1" || guestParam === "true";
        return { roomCode: room, fp, guest };
      }
    } catch {
      // Fall through to plain 6-character code parsing
    }
  }

  const normalized = normalizeRoomCode(trimmed);
  if (isValidRoomCode(normalized)) {
    return { roomCode: normalized, guest: false };
  }

  return null;
}

export async function cancelBarcodeScan(): Promise<void> {
  try {
    const { cancel } = await import("@tauri-apps/plugin-barcode-scanner");
    await cancel();
  } catch {
    // Ignore cancellation errors if scanner already closed
  }
}
