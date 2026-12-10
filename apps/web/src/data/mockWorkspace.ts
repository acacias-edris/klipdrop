import type { ClipboardItem, PeerDevice, TransferItem } from "@klipdrop/ui";

const RECEIPT_THUMBNAIL_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="192" height="128" viewBox="0 0 192 128">',
  '<rect x="36" y="10" width="120" height="108" rx="6" fill="#FFFFFF" stroke="#DCE1E8" stroke-width="1"/>',
  '<text x="96" y="30" text-anchor="middle" font-family="monospace" font-size="9" font-weight="700" fill="#0F1419">NORTHSIDE ROASTERS</text>',
  '<line x1="48" y1="38" x2="144" y2="38" stroke="#DCE1E8" stroke-width="1"/>',
  '<text x="48" y="54" font-family="monospace" font-size="8" fill="#4B5563">Pour Over</text>',
  '<text x="144" y="54" text-anchor="end" font-family="monospace" font-size="8" fill="#0F1419">$6.50</text>',
  '<text x="48" y="68" font-family="monospace" font-size="8" fill="#4B5563">Oat Cortado</text>',
  '<text x="144" y="68" text-anchor="end" font-family="monospace" font-size="8" fill="#0F1419">$5.50</text>',
  '<text x="48" y="82" font-family="monospace" font-size="8" fill="#4B5563">Croissant</text>',
  '<text x="144" y="82" text-anchor="end" font-family="monospace" font-size="8" fill="#0F1419">$2.50</text>',
  '<line x1="48" y1="90" x2="144" y2="90" stroke="#DCE1E8" stroke-width="1"/>',
  '<text x="48" y="104" font-family="monospace" font-size="9" font-weight="700" fill="#0F1419">TOTAL</text>',
  '<text x="144" y="104" text-anchor="end" font-family="monospace" font-size="9" font-weight="700" fill="#059669">$14.50</text>',
  "</svg>",
].join("");

export const RECEIPT_THUMBNAIL_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  RECEIPT_THUMBNAIL_SVG
)}`;

export const INITIAL_DEVICES: PeerDevice[] = [
  {
    id: "dev-mint-laptop",
    name: "Mint-Laptop",
    os: "linux",
    path: "local",
    isThisDevice: true,
    trusted: true,
  },
  {
    id: "dev-pixel-9",
    name: "Pixel 9 Pro",
    os: "android",
    path: "lan",
    trusted: true,
  },
  {
    id: "dev-work-macbook",
    name: "Work MacBook",
    os: "macos",
    path: "p2p",
    trusted: true,
  },
  {
    id: "dev-ipad-safari",
    name: "iPad Air Safari",
    os: "ios",
    path: "relay",
    trusted: false,
    relayRemainingMb: 840,
    relayCapMb: 1024,
  },
];

export const INITIAL_CLIPS: ClipboardItem[] = [
  {
    id: "clip-otp-1",
    kind: "otp",
    content: "482910",
    sourceDevice: "Pixel 9 Pro",
    sourcePath: "lan",
    relativeTime: "Just now",
    sensitive: true,
  },
  {
    id: "clip-url-2",
    kind: "url",
    content: "https://github.com/klipdrop/klipdrop-core/pull/42",
    sourceDevice: "Work MacBook",
    sourcePath: "p2p",
    relativeTime: "3m ago",
  },
  {
    id: "clip-code-3",
    kind: "text",
    content:
      "const CHUNK_SIZE = 65_536; // 64 KiB SCTP ceiling\nconst HIGH_WATER_MARK = 1_048_576;",
    sourceDevice: "Mint-Laptop",
    sourcePath: "lan",
    relativeTime: "11m ago",
  },
  {
    id: "clip-img-4",
    kind: "image",
    content: "receipt_northside_roasters.png",
    imageCaption: "Northside Roasters · Total $14.50",
    imageSizeLabel: "248 KB",
    imagePreviewUrl: RECEIPT_THUMBNAIL_DATA_URL,
    sourceDevice: "iPad Air Safari",
    sourcePath: "relay",
    relativeTime: "28m ago",
  },
];

export const INITIAL_TRANSFERS: TransferItem[] = [
  {
    id: "tx-active-1",
    filename: "design-system-v4.tar.zst",
    sizeLabel: "412.0 MB",
    speedMbpsLabel: "64.8 MB/s",
    progressPercent: 68,
    status: "active",
    policy: "rename",
    targetDevice: "Pixel 9 Pro",
    direction: "send",
  },
  {
    id: "tx-skipped-2",
    filename: "IMG_0421.jpg",
    sizeLabel: "4.8 MB",
    speedMbpsLabel: "0.0 MB/s",
    progressPercent: 0,
    status: "skipped",
    policy: "skip",
    targetDevice: "Work MacBook",
    direction: "receive",
  },
];
