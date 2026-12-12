export type AndroidSharePayload =
  | { kind: "text"; text: string }
  | { kind: "image"; base64Png: string }
  | { kind: "files"; paths: string[] };

declare global {
  interface Window {
    KlipDropAndroid?: {
      consumePendingShares?: () => string;
    };
    __klipdropOnAndroidShare?: (payload: unknown) => void;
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
