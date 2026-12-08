# KlipDrop Design System ("Tactile Swiss Utility")

## 1. Aesthetic Direction
- **Vibe:** Precision hardware utility meets calm studio software (inspired by Braun Dieter Rams controls, Linear's crisp spacing, and Raycast's speed).
- **Theme Strategy:** Dark-first Obsidian Slate default with a clean Paper Daylight light mode toggle. No neon purple SaaS gradients, no glassmorphism soup, no decorative stock illustrations.
- **Signature Visual Element:** Explicit **Connection Path Pills** so users always trust how bytes move:
  - `LAN Direct` (Emerald `#10B981` dot — local Wi-Fi, unlimited, 0ms cloud)
  - `P2P Direct` (Sky `#0EA5E9` dot — direct STUN tunnel across networks)
  - `Encrypted Relay` (Amber `#F59E0B` dot — Cloudflare TURN fallback + remaining daily MB meter)

## 2. Semantic Color Tokens (`packages/ui/src/styles/tokens.css`)
| Token | Dark Mode (Default) | Light Mode | Role |
| :--- | :--- | :--- | :--- |
| `--bg-canvas` | `#0B0D10` | `#F6F7F9` | App background |
| `--bg-surface` | `#13171D` | `#FFFFFF` | Cards, panels, dropzone |
| `--bg-elevated` | `#1B212A` | `#EDF0F4` | Hover states, modals, active pills |
| `--border-subtle` | `#252D38` | `#DCE1E8` | Hairline 1px structural dividers |
| `--border-strong` | `#394455` | `#B8C2D0` | Focus rings, drag-over active border |
| `--text-primary` | `#F3F5F8` | `#0F1419` | Primary headings, clip content |
| `--text-secondary` | `#94A3B8` | `#4B5563` | Device metadata, timestamps, speeds |
| `--text-muted` | `#64748B` | `#6B7280` | Hints, keyboard shortcut badges |
| `--accent-primary` | `#3B82F6` | `#2563EB` | Primary CTA, pair button, progress fill |
| `--text-on-accent` | `var(--bg-canvas)` | `var(--bg-surface)` | Primary CTA label on `--accent-primary` |
| `--status-lan` | `#10B981` | `#059669` | LAN Direct badge & online dot |
| `--status-p2p` | `#0EA5E9` | `#0284C7` | P2P Direct badge |
| `--status-relay` | `#F59E0B` | `#D97706` | Encrypted TURN Relay badge & warning |
| `--status-danger` | `#EF4444` | `#DC2626` | Disconnect / transfer failed / unpair |

## 3. Typography & Monospace Discipline
- **UI Sans:** `Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`
- **Data / Codes / File Sizes / Speeds:** `JetBrains Mono, ui-monospace, monospace` with `font-variant-numeric: tabular-nums` (mandatory on transfer speeds, progress %, and 6-char pairing codes so numbers never jitter).
- **Type Scale:** App Title `16px/600` | Section Label `12px/600 uppercase tracking-wider` | Card Body `14px/400` | Clip Code/OTP `15px/600 mono` | Pairing Code `28px/700 mono tracking-[0.25em]`.

## 4. Layout Rhythm, Shape & Motion
- **8px Spacing Grid:** Panel padding `16px`, card gaps `12px`, compact desktop sidebar width `260px`, mobile bottom tab bar height `60px`.
- **Border Radius:** Cards/Panels `12px`, Buttons/Inputs `8px`, Status Pills `9999px`.
- **Elevation:** Flat 1px borders (`--border-subtle`) over drop shadows; reserve subtle `0 8px 24px rgba(0,0,0,0.28)` strictly for floating Pairing Modal and Toast notifications.
- **Motion:** Snappy utility curves (`150ms cubic-bezier(0.2, 0, 0, 1)`). Dropzone border pulses softly on file drag-over; copy-card flashes a crisp 150ms emerald checkmark.

## 5. Core Component Recipes & Anti-AI-Slop Guardrails
- **1-Click Clipboard Card:** Entire card is clickable (zero tiny hidden copy buttons) with instant "Copied" state, content-type tag (`Text`, `URL`, `OTP`, `Image`), source device badge, and timestamp.
- **Transfer Row:** File icon + filename truncation + `tabular-nums` speed (`48.2 MB/s`) + slim 4px progress bar + Duplicate Action pill (`Skip` / `Rename` / `Overwrite`).
- **DO NOT:** Use marketing hero banners inside the app workspace, purple/pink gradients, floating 3D blobs, emoji-stuffed headings, or nested scrollbars inside cards.
