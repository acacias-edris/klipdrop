export type AndroidSharePayload =
  | { kind: "text"; text: string }
  | { kind: "image"; base64Png: string }
  | { kind: "files"; paths: string[] };

export type ShizukuState =
  | "unavailable"
  | "not_running"
  | "permission_required"
  | "ready"
  | "active";

export interface ShizukuStatus {
  state: ShizukuState;
  enabled: boolean;
  installed: boolean;
  running: boolean;
  permissionGranted: boolean;
  serviceBound: boolean;
}

declare global {
  interface Window {
    KlipDropAndroid?: {
      consumePendingShares?: () => string;
      getShizukuStatus?: () => string;
      requestShizukuPermission?: () => void;
      setShizukuAutoSync?: (enabled: boolean) => void;
    };
    __klipdropOnAndroidShare?: (payload: unknown) => void;
    __klipdropOnShizukuStatusChanged?: (status: unknown) => void;
  }
}

export function parseAndroidSharePayload(raw: unknown): AndroidSharePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;

  if (candidate.kind === "text" && typeof candidate.text === "string") {
    return candidate.text.trim() ? { kind: "text", text: candidate.text } : null;
  }

  if (candidate.kind === "image" && typeof candidate.base64Png === "string") {
    return candidate.base64Png.trim()
      ? { kind: "image", base64Png: candidate.base64Png }
      : null;
  }

  if (candidate.kind === "files" && Array.isArray(candidate.paths)) {
    const paths = candidate.paths.filter(
      (entry): entry is string => typeof entry === "string" && entry.trim().length > 0
    );
    return paths.length > 0 ? { kind: "files", paths } : null;
  }

  return null;
}

export function consumePendingAndroidShares(): AndroidSharePayload[] {
  if (typeof window === "undefined") return [];
  const rawJson = window.KlipDropAndroid?.consumePendingShares?.();
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(parseAndroidSharePayload)
      .filter((item): item is AndroidSharePayload => item !== null);
  } catch {
    return [];
  }
}

export function base64PngToImageFile(base64Png: string): File {
  const binary = atob(base64Png);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], `shared_${Date.now()}.png`, { type: "image/png" });
}

export function parseShizukuStatus(raw: unknown): ShizukuStatus | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Record<string, unknown>;
  const state = candidate.state;
  if (
    state !== "unavailable" &&
    state !== "not_running" &&
    state !== "permission_required" &&
    state !== "ready" &&
    state !== "active"
  ) {
    return null;
  }
  return {
    state,
    enabled: Boolean(candidate.enabled),
    installed: Boolean(candidate.installed),
    running: Boolean(candidate.running),
    permissionGranted: Boolean(candidate.permissionGranted),
    serviceBound: Boolean(candidate.serviceBound),
  };
}

export function getAndroidShizukuStatus(): ShizukuStatus | null {
  if (typeof window === "undefined") return null;
  const rawJson = window.KlipDropAndroid?.getShizukuStatus?.();
  if (!rawJson) return null;
  try {
    return parseShizukuStatus(JSON.parse(rawJson));
  } catch {
    return null;
  }
}

export function requestAndroidShizukuPermission(): void {
  if (typeof window === "undefined") return;
  window.KlipDropAndroid?.requestShizukuPermission?.();
}

export function setAndroidShizukuAutoSync(enabled: boolean): void {
  if (typeof window === "undefined") return;
  window.KlipDropAndroid?.setShizukuAutoSync?.(enabled);
}
