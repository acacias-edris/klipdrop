export * from "./types";

import { isTauriRuntime, type TransportAdapter, type TransportCallbacks } from "./types";

export async function createTransportAdapter(
  callbacks: TransportCallbacks,
  initiallyPaused: boolean
): Promise<TransportAdapter> {
  if (isTauriRuntime()) {
    const { TauriInvokeTransport } = await import("./tauri-transport");
    return new TauriInvokeTransport(callbacks);
  }
  const { WebRtcTransport } = await import("./webrtc-transport");
  return new WebRtcTransport(callbacks, initiallyPaused);
}
