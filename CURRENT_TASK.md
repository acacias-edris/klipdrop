## Phase 1 · Visual North Star: Visual QA Gate (2026-12-08)

> Checked against DESIGN_SYSTEM.md ("Tactile Swiss Utility"). Classes use the Tailwind v4 CSS-variable shorthand `bg-(--token)`. If tokens are aliased in `@theme`, swap in those names.
> All values were measured from the screenshots. Desktop px = CSS px. Mobile px = screenshot px ÷ 2.05.

### Gate precondition
- [ ] **Recapture at the real target viewports before sign-off.** Both "1440" files are 1920×1047 full-window captures that include browser chrome (viewport ≈ 1920×967). The mobile file is 800×1758, which works out to ≈ 390×857, not 844. Re-shoot with Playwright `viewport: { width: 1440, height: 900 }` / `{ width: 390, height: 844, deviceScaleFactor: 2 }`, with no browser chrome, and re-verify P1-10.

### P0: Contrast / theme breakage
- [ ] **P0-1 · Primary CTA label in dark mode: Pair Device (desktop + mobile) and Send Clipboard (mobile)**
  - Wrong: white on `--accent-primary #3B82F6` = **3.68:1**. That fails AA 4.5:1 at 13–16px/600.
  - Fix: add an alias token in `tokens.css`: `--text-on-accent: var(--bg-canvas)` (dark) / `var(--bg-surface)` (light). Then `text-(--text-on-accent)` gives 5.29:1 in dark and 5.17:1 in light. Add it to DESIGN_SYSTEM.md §2. No new hex values.
- [ ] **P0-2 · `P` shortcut badge inside the Pair Device button (header right)**
  - Wrong: `#CEDEF8` on `#3B82F6` = **2.7:1**. It also adds clutter inside the CTA.
  - Fix: remove it from the button and add `aria-keyshortcuts="P" title="Pair device (P)"`. If a visible hint is needed, put it outside the button: `h-5 px-1.5 rounded-md border border-(--border-subtle) font-mono text-xs text-(--text-secondary)`.
- [ ] **P0-3 · Informational text set in `--text-muted` (dark)**
  - Regions: clip timestamps (Just now / 3m ago / 11m ago / 28m ago), "This Device", transfer "68%", "Skipped · SHA-256 match", the dropzone sub-line, "Daily relay", "Copy latest", and the section labels DEVICE RADAR / LIVE SCRATCHPAD / FILE TRANSFERS.
  - Wrong: `#64748B` = **3.78:1** on surface and **4.09:1** on canvas. The spec already assigns timestamps, speeds and metadata to secondary.
  - Fix: `text-(--text-secondary)` (7.01:1). Keep `--text-muted` only for kbd badges and input placeholders.
- [ ] **P0-4 · "Click card to copy" hint inside the OTP well**
  - Wrong: muted on elevated = **3.40:1** in dark and **4.23:1** in light.
  - Fix: `text-(--text-secondary)`. Better: move the hint to the card header as a hover swap for the timestamp (`opacity-0 group-hover:opacity-100 transition-opacity duration-150`).
- [ ] **P0-5 · Content-type tags (OTP / URL / Image), all clip cards, both breakpoints**
  - Wrong (light): OTP **2.88:1**, Image **3.11:1**, URL **3.86:1**. Wrong (dark): URL **3.78:1**. OTP reuses `--status-lan` and Image reuses `--status-p2p`, so they read as Connection Path Pills and blur the signature element.
  - Fix: make the tags neutral and give them a different shape from status pills: `inline-flex h-6 items-center gap-1 rounded-lg bg-(--bg-elevated) px-2 text-xs font-semibold text-(--text-primary)`, icon `size-3.5 text-(--text-secondary)`. Use the `--status-*` hues only for path pills and dots.
- [ ] **P0-6 · Light-mode theme leak: Image clip thumbnail frame**
  - Wrong: the frame background is hard-coded `#1B212A` (dark elevated), which shows as a black letterbox on a white card.
  - Fix: `bg-(--bg-elevated) border border-(--border-subtle) rounded-lg`. Grep `packages/ui` for `#1B212A` / `bg-[#` and replace them with tokens.

### P1: Desktop rhythm, hierarchy and alignment
- [ ] **P1-1 · Panel header rows don't share a baseline**
  - Wrong: the section label sits at y=164 in Radar/Scratchpad but y=168 in Transfers. The first content row starts at 189 / 191 / 199. The cause is the Target select (32px), which is taller than the other header controls.
  - Fix: every panel header gets `flex h-10 items-center justify-between mb-2`, and the Target select gets `h-8 rounded-lg`.
- [ ] **P1-2 · Card gap rhythm (all lists + mobile)**
  - Wrong: Scratchpad uses 12px ✓, Device Radar 16px, Transfers 16px, and the mobile scratchpad ≈ 18px. The spec is 12px.
  - Fix: every list uses `flex flex-col gap-3`. Remove per-card `mb-*` / `space-y-4`.
- [ ] **P1-3 · Scratchpad composer row**
  - Wrong: the input is 36px tall and Push is 32px, so their top and bottom edges don't line up.
  - Fix: both `h-9 rounded-lg`, with the row set to `flex items-stretch gap-2`.
- [ ] **P1-4 · Clip body left edge jumps between cards**
  - Wrong: OTP/Text content starts at x=306 inside a well. URL text starts at x=293 with no well, and the Image thumbnail also starts at x=293, so the edge moves 13px from card to card. The bordered wells also look like editable inputs, which contradicts the whole-card-click recipe.
  - Fix: one `ClipBody` wrapper for OTP/Text/URL: `rounded-lg bg-(--bg-elevated) px-3 py-2.5 border-0`. The Image row aligns to the same `px-3` inset.
- [ ] **P1-5 · Transfer row right cluster (IMG_0421.jpg)**
  - Wrong: "Skipped · SHA-256 match" stops ≈ 82px short of the row's right edge, while Rename / × sit flush. It's plain text where the spec calls for a Duplicate Action pill.
  - Fix: right cluster `ml-auto flex items-center gap-2`. Status pill `h-6 rounded-full bg-(--bg-elevated) px-2.5 text-xs text-(--text-secondary)`, flush to the same right edge as ×.
- [ ] **P1-6 · Progress bar + relay meter tracks are invisible**
  - Wrong: the track is `#1B212A` on `#13171D` = 1.11:1 (1.14:1 in light). The 32% remainder disappears and "68%" floats on its own.
  - Fix: track `h-1 rounded-full bg-(--border-subtle)`. Percent label `w-10 text-right font-mono tabular-nums text-xs text-(--text-secondary)`.
- [ ] **P1-7 · Selected device card (Pixel 9 Pro)**
  - Wrong: the selected state is `bg-elevated + border-strong`, which are the same tokens as hover and focus ring, so selected, hover and focused look identical.
  - Fix: `data-[selected=true]:border-(--accent-primary) data-[selected=true]:bg-(--bg-surface)`. Keep `--border-strong` for `focus-visible:` only.
- [ ] **P1-8 · "This Device" is stated three times + the Mint-Laptop card breaks the card template**
  - Wrong: it appears as the header chip "Mint-Laptop (This Device)", the sidebar subtitle "This Device", and the "Local" pill. The Mint-Laptop card also puts a pill top-right instead of the trust icon, so its height differs from the other cards.
  - Fix: header chip `lg:hidden` (the sidebar covers it on desktop). Drop the "Local" pill. All device cards use `grid gap-3` (title row + path row).
- [ ] **P1-9 · Device card path row (iPad Air Safari)**
  - Wrong: only ≈ 5px separates the "Encrypted Relay" pill from Send in the 260px sidebar, so any longer label ("Encrypted Relay · 840 MB left today") will collide with it.
  - Fix: row `flex items-center gap-2`, pill `min-w-0 truncate`, Send `ml-auto shrink-0`. Or make Send an icon button `size-8 rounded-lg` with `aria-label="Send to iPad Air Safari"`.
- [ ] **P1-10 · Column density**
  - Wrong: Scratchpad and Transfers split 1fr/1fr (830px each). Transfers content ends at y≈500, leaving ≈ 55% of the column empty, and clip cards use about half their width.
  - Fix: `grid-cols-[260px_minmax(0,1fr)_minmax(360px,420px)]`. Re-verify at 1440, which gives 260 / ~760 / 420.
- [ ] **P1-11 · Mono discipline**
  - Wrong: the Image clip meta "248 KB" is set in sans. The spec requires mono for file sizes.
  - Fix: wrap sizes in `font-mono tabular-nums`.
- [ ] **P1-12 · Path visibility on clip source badges (desktop + mobile)**
  - Wrong: the "Pixel 9 Pro / Work MacBook / Mint-Laptop / iPad Air Safari" chips carry no path dot, so the scratchpad doesn't show how bytes moved.
  - Fix: prefix each chip with `size-1.5 rounded-full bg-(--status-lan|--status-p2p|--status-relay)`.

### P1: Mobile (390)
- [ ] **P1-M1 · Header tap targets under 44px**
  - Wrong: the theme toggle is ≈ 42×38, Pair Device ≈ 38 tall, and Sync ≈ 42 tall.
  - Fix: `h-11 min-w-11` on all three. Below `sm:`, make Pair Device an icon button `size-11` with `aria-label="Pair device"` to free up width.
- [ ] **P1-M2 · Header inset**
  - Wrong: the header uses a 12px inset (logo x≈12, Pair right edge ≈ 12px from the screen edge) while content uses 16px.
  - Fix: header `px-4`.
- [ ] **P1-M3 · Bottom composer tap targets**
  - Wrong: the input is ≈ 40px tall and Send Clipboard ≈ 42px.
  - Fix: both `h-11 rounded-lg`. Keep the input at `text-base` (16px prevents iOS zoom-on-focus).
- [ ] **P1-M4 · Double hairline above the composer**
  - Wrong: two 1px rules ≈ 8px apart.
  - Fix: one `border-t border-(--border-subtle)` on the composer. Remove `border-b` from the scroll region / wrapper.
- [ ] **P1-M5 · Bottom tab bar**
  - Wrong: it's ≈ 57px tall (the spec is 60px), with no safe-area inset. The labels sit ≈ 13px from the bottom and collide with the iOS home indicator in a standalone PWA.
  - Fix: `box-content h-15 pb-[env(safe-area-inset-bottom)]`, plus `viewport-fit=cover` in the viewport meta. Offset the composer by `bottom-[calc(60px+env(safe-area-inset-bottom))]`.
- [ ] **P1-M6 · Image clip meta truncation**
  - Wrong: "Northside Roasters · Total $14.50 · 2…" cuts off the file size, which is the most useful fact.
  - Fix: two lines. Line 1 `truncate`, line 2 `font-mono tabular-nums text-xs text-(--text-secondary)` (size). Text column `min-w-0 flex-1`.
- [ ] **P1-M7 · Text/code clip wrapping**
  - Wrong: "// 64 KiB / SCTP ceiling" wraps with the continuation flush left, so it reads as a new statement.
  - Fix: render each line as its own block with `whitespace-pre-wrap [overflow-wrap:anywhere] pl-[2ch] -indent-[2ch]` (hanging indent). Don't use horizontal scroll, since the spec bans nested scrollbars.

