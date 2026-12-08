import { RELAY_DAILY_LIMIT_MB } from "@klipdrop/protocol";

const DIRECT_LARGE_FILES_KEY = "klipdrop_direct_only_large_files";

function utcDateKey(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function relayStorageKey(now = new Date()): string {
  return `klipdrop_relay_bytes_${utcDateKey(now)}`;
}

export function getRelayUsedBytes(): number {
  try {
    const raw = window.localStorage.getItem(relayStorageKey());
    const parsed = Number(raw ?? "0");
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function addRelayBytes(deltaBytes: number): number {
  if (!Number.isFinite(deltaBytes) || deltaBytes <= 0) {
    return getRelayUsedBytes();
  }
  const next = getRelayUsedBytes() + deltaBytes;
  try {
    window.localStorage.setItem(relayStorageKey(), String(Math.round(next)));
  } catch {
    // Ignore storage quota errors in restricted browsing contexts
  }
  return next;
}

export function getRelayRemainingMb(capMb = RELAY_DAILY_LIMIT_MB): number {
  const usedMb = getRelayUsedBytes() / (1024 * 1024);
  return Math.max(0, Math.round(capMb - usedMb));
}

export function isRelayCapReached(capMb = RELAY_DAILY_LIMIT_MB): boolean {
  return getRelayUsedBytes() >= capMb * 1024 * 1024;
}

export function getDirectOnlyLargeFiles(): boolean {
  try {
    return window.localStorage.getItem(DIRECT_LARGE_FILES_KEY) === "1";
  } catch {
    return false;
  }
}

export function setDirectOnlyLargeFiles(enabled: boolean): void {
  try {
    window.localStorage.setItem(DIRECT_LARGE_FILES_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors
  }
}
