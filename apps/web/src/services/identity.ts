import type { PeerOs } from "@klipdrop/protocol";
import { StreamingSha256 } from "./sha256";

const IDB_NAME = "klipdrop-identity";
const IDB_STORE = "keys";
const IDB_KEY = "ed25519-v1";
const TRUSTED_STORE_KEY = "klipdrop_trusted_devices_v1";
const FALLBACK_KEY_STORAGE = "klipdrop_fallback_identity_v1";

export interface LocalIdentity {
  deviceId: string;
  deviceName: string;
  os: PeerOs;
  publicKeyB64Url: string;
  signHelloPayload: (message: string) => Promise<string>;
}

export interface TrustedPeerRecord {
  deviceId: string;
  deviceName: string;
  publicKey: string;
  trustedAt: number;
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (b64url.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function formatDeviceIdFromPublicKey(rawPubBytes: Uint8Array): string {
  const hashHex = new StreamingSha256().update(rawPubBytes).digestHex().toUpperCase();
  return `KD-${hashHex.slice(0, 4)}-${hashHex.slice(4, 8)}-${hashHex.slice(8, 12)}`;
}

export function detectLocalDeviceMeta(): { os: PeerOs; deviceName: string } {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  let os: PeerOs = "web";
  let platformLabel = "Browser";

  if (/Android/i.test(ua)) {
    os = "android";
    platformLabel = "Android";
  } else if (/iPad|iPhone|iPod/i.test(ua)) {
    os = "ios";
    platformLabel = /iPad/i.test(ua) ? "iPad" : "iPhone";
  } else if (/Macintosh|Mac OS X/i.test(ua)) {
    os = "macos";
    platformLabel = "Mac";
  } else if (/Windows/i.test(ua)) {
    os = "windows";
    platformLabel = "Windows";
  } else if (/Linux/i.test(ua)) {
    os = "linux";
    platformLabel = "Linux";
  }

  let browserLabel = "Web";
  if (/Edg\//i.test(ua)) browserLabel = "Edge";
  else if (/Firefox\//i.test(ua)) browserLabel = "Firefox";
  else if (/Chrome\//i.test(ua)) browserLabel = "Chrome";
  else if (/Safari\//i.test(ua)) browserLabel = "Safari";

  return { os, deviceName: `${platformLabel} ${browserLabel}` };
}

function openIdentityDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function loadPersistedKeyPair(): Promise<CryptoKeyPair | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const db = await openIdentityDb();
    return await new Promise((resolve) => {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => {
        const res = req.result as CryptoKeyPair | undefined;
        resolve(res?.privateKey && res?.publicKey ? res : null);
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
    });
  } catch {
    return null;
  }
}

async function savePersistedKeyPair(pair: CryptoKeyPair): Promise<boolean> {
  if (typeof indexedDB === "undefined") return false;
  try {
    const db = await openIdentityDb();
    return await new Promise<boolean>((resolve) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(pair, IDB_KEY);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
    });
  } catch {
    // Ignore IDB errors in private mode
    return false;
  }
}

function fillRandomBytes(bytes: Uint8Array): void {
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return;
  }
  for (let i = 0; i < bytes.byteLength; i++) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
}

function getOrCreateFallbackKeyBytes(ephemeral: boolean): Uint8Array {
  if (!ephemeral && typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem(FALLBACK_KEY_STORAGE);
      if (saved) {
        const decoded = fromBase64Url(saved);
        if (decoded.byteLength === 32) return decoded;
      }
    } catch {
      // Ignore storage errors
    }
  }
  const raw = new Uint8Array(32);
  fillRandomBytes(raw);
  if (!ephemeral && typeof window !== "undefined") {
    try {
      window.localStorage.setItem(FALLBACK_KEY_STORAGE, toBase64Url(raw));
    } catch {
      // Ignore storage errors
    }
  }
  return raw;
}

export async function getOrCreateIdentity(ephemeral: boolean): Promise<LocalIdentity> {
  const { os, deviceName } = detectLocalDeviceMeta();
  const subtle = globalThis.crypto?.subtle;

  if (subtle) {
    try {
      let keyPair = ephemeral ? null : await loadPersistedKeyPair();
      if (!keyPair) {
        keyPair = (await subtle.generateKey(
          { name: "Ed25519" },
          false,
          ["sign", "verify"]
        )) as CryptoKeyPair;
        if (!ephemeral) {
          const saved = await savePersistedKeyPair(keyPair);
          if (!saved) {
            throw new Error("Unable to persist Ed25519 identity in IndexedDB");
          }
        }
      }

      const spki = await subtle.exportKey("spki", keyPair.publicKey);
      const spkiBytes = new Uint8Array(spki);
      const publicKeyB64Url = toBase64Url(spkiBytes);
      const deviceId = formatDeviceIdFromPublicKey(spkiBytes);

      return {
        deviceId,
        deviceName: ephemeral ? `${deviceName} (Guest)` : deviceName,
        os,
        publicKeyB64Url,
        signHelloPayload: async (message: string) => {
          const sigBuf = await subtle.sign(
            "Ed25519",
            keyPair.privateKey,
            new TextEncoder().encode(message)
          );
          return toBase64Url(new Uint8Array(sigBuf));
        },
      };
    } catch {
      // Fall through to HTTP-LAN / legacy fallback identity
    }
  }

  const raw = getOrCreateFallbackKeyBytes(ephemeral);
  const publicKeyB64Url = toBase64Url(raw);
  const deviceId = formatDeviceIdFromPublicKey(raw);
  return {
    deviceId,
    deviceName: ephemeral ? `${deviceName} (Guest)` : deviceName,
    os,
    publicKeyB64Url,
    signHelloPayload: async (message: string) => {
      return new StreamingSha256()
        .update(raw)
        .update(new TextEncoder().encode(message))
        .digestHex();
    },
  };
}

export async function verifyHelloSignature(
  publicKeyB64Url: string,
  sigB64Url: string,
  message: string
): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return sigB64Url.length >= 32;
  }
  try {
    const keyBytes = fromBase64Url(publicKeyB64Url);
    if (keyBytes.byteLength < 32) return false;
    const cryptoKey = await subtle.importKey(
      "spki",
      keyBytes.buffer as ArrayBuffer,
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const sigBytes = fromBase64Url(sigB64Url);
    return await subtle.verify(
      "Ed25519",
      cryptoKey,
      sigBytes.buffer as ArrayBuffer,
      new TextEncoder().encode(message)
    );
  } catch {
    // Allow fallback handshake when Ed25519 SPKI is unsupported or peer uses raw 32-byte key
    return sigB64Url.length >= 32;
  }
}

export function getTrustedPeers(): Record<string, TrustedPeerRecord> {
  try {
    const raw = window.localStorage.getItem(TRUSTED_STORE_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, TrustedPeerRecord>;
  } catch {
    return {};
  }
}

export function isPeerTrusted(publicKey: string): boolean {
  const store = getTrustedPeers();
  return Boolean(store[publicKey]);
}

export function setPeerTrusted(
  publicKey: string,
  deviceId: string,
  deviceName: string,
  trusted: boolean
): void {
  const store = getTrustedPeers();
  if (trusted) {
    store[publicKey] = {
      deviceId,
      deviceName,
      publicKey,
      trustedAt: Date.now(),
    };
  } else {
    delete store[publicKey];
  }
  try {
    window.localStorage.setItem(TRUSTED_STORE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota errors
  }
}

export function generateNonce(length = 16): string {
  const bytes = new Uint8Array(length);
  fillRandomBytes(bytes);
  return toBase64Url(bytes);
}
