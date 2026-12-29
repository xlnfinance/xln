# XLN design guidelines

Ten geometric rules for the React wallet, adapted from @jaimintf. A rule is met when its formula holds, not when a screen looks right.

**Base.** Monochrome first. Hue carries financial meaning only: bar width is dollars, colour is safety (`docs/owner-profile.md:85`). Distances and radii come from `styles/tokens.css`. Nothing here permits removing or hiding a feature.

**Audit basis.** Initial static read of `ui/src/` at `421ea2820`; rules 1, 3, 4, 5, 7, 8, 9, and 10 were subsequently applied in `58e13afe3` and `cb41446fe` (rule 6 CSV date fixed; Activity split-day label remains open). Paths are relative to `ui/src/`. Pixel values are calculated from source, not measured in a browser.

| # | Rule | Status | Main gap / applied change |
|---|---|---|---|
| 1 | Sidebar grid | ✓ | 3-column grid applied in `styles/parts.css` (`58e13afe3`) |
| 2 | No false peaks | ✓ | No measured curves exist yet |
| 3 | Concentric radii | ✓ | QR frame updated to `--radius-s` with `padding: 0` (`58e13afe3`) |
| 4 | Whole route visible | ✓ | Graph 3D fits free viewport & clears desktop drawer (`58e13afe3`, `cb41446fe`) |
| 5 | Shared baseline | ✓ | Move place cards use `grid-template-rows: subgrid` (`58e13afe3`) |
| 6 | Natural time origin | ◐ | CSV uses local `en-CA` date (`58e13afe3`); Activity paged day label open |
| 7 | Round caps | ✓ | Board donut trims `capDeg` & keeps small slices (`58e13afe3`, `cb41446fe`); hold ring uses `butt` |
| 8 | Optical marks | ✓ | Default mark & picker sizes normalized to `32` (`58e13afe3`) |
| 9 | QR quiet zone | ✓ | `margin: 4` baked in, zero frame padding, single `#f6f7f4` bg (`58e13afe3`) |
| 10 | True centroid | ✓ | Graph 3D orbits geometric centroid (`58e13afe3`) |

## 1. Line up the sidebar

**Formula:** `grid-template-columns: 32px minmax(0, 1fr) auto; column-gap: 12px; padding-inline: 8px`. Icons are centred in column 1. With the 12px mast padding, every icon centre is at x = 36 and every label starts at x = 64.
**Maps to:** `.ledger-brand`, `.entity-switch`, `.network-button`, `.place`, `.nav-count`.

- ✗ These rows are independent flex boxes, so labels start at four positions:
  - `.place`: x = 48 (`styles/parts.css:47-52`)
  - `.network-button`: x = 57 (`styles/parts.css:80-86`)
  - `.ledger-brand`: x = 58 (`styles/parts.css:20-24`)
  - `.entity-switch`: x = 64 (`styles/app/controls.css`)
- ✗ The network chevron ends 5px left of the entity chevron (13px against 8px padding).
- ✓ Activity rows use a named grid with fixed icon, status and date columns (`styles/wallet/movements.css`).

```css
/* parts.css */
@media (min-width: 841px) {
  .ledger-mast :is(.ledger-brand, .entity-switch, .network-button, .place) {
    display: grid; grid-template-columns: 32px minmax(0, 1fr) auto;
    grid-auto-flow: column; column-gap: 12px; padding-inline: 8px;
  }
  .ledger-mast :is(.ledger-brand, .entity-switch, .network-button, .place) > :first-child { justify-self: center; }
  .ledger-mast .network-button > span:not(.mark) { grid-column: 2; }
}
```

## 2. Remove false peaks

**Formula:** for secants `d[i]`, the tangent `m[i] = 0` when `d[i-1] * d[i] <= 0`; otherwise `|m[i]| <= 3 * min(|d[i-1]|, |d[i]|)`. Every drawn y stays between its two neighbouring samples.
**XLN rule:** a committed balance changes only at a commit, so draw it as `step-after`. Use monotone cubic only for sampled continuous values such as prices. Never use Catmull-Rom, cardinal or natural splines.
**Maps to:** any future balance, price or depth chart; `ValueBar`; Graph 3D playback.

- ✓ Money bars are plain rectangles (`components/value/VisualValue.tsx:67`).
- ✓ Order book depth is a linear width (`components/Orderbook.tsx:41`).
- ✓ Playback uses a clamped linear interpolation (`components/graph3d/scenarios.ts:487,508`).
- ✓ Exempt: the receipt mark overshoots to 1.06 (`styles/app/receipts.css`). It is decoration. Never reuse that easing on a value.

## 3. Keep the border even

**Formula:** `innerRadius = max(0, outerRadius - padding)`.
**Scope:** applies when the inner surface follows the outer corner (`padding < outerRadius`). At `padding >= outerRadius` the result is 0 and the corners no longer relate, so a separate control uses `--radius-s`.
**Maps to:** `.qr`, `.picker-panel`, `.picker-menu`, `.sheet`, cards.

- ✓ Picker, desktop: 20 − 6 = 14 (`styles/picker.css:234,293,307`).
- ✓ Picker, phone: 24 − 10 = 14 on the sides (`styles/picker.css:447,481`).
- ✗ QR: 16 − 12 = 4, but the image uses 8 (`styles/app/gate.css`). The rule 9 fix removes this pair.
- ✗ Radii outside the token scale: 30px (`styles/liquid-glass.css:54`), 18px (`styles/formation.css:94`). Replace with a token when the file is next edited.

## 4. Show the whole route

**Formula:** let `F` be the stage minus every overlay, with size `Fw × Fh`. Centre the projection on `F`, then set `f = 0.92 * min(Fw, Fh)`, `pad = 62` (44 maximum node radius + 18 label) and

`distance = max over nodes( |rx| * f / (Fw/2 - pad), |ry| * f / (Fh/2 - pad) ) - k`

per node, where `k = y * sin(pitch) + rz * cos(pitch)`. Take the largest per-node result and clamp it to 4.5–20.
**Maps to:** `MonochromeGraph3D`, `GraphInspector`, page content above the tab bar.

- ✓ The scrubber has its own grid row, so it never covers the canvas (`styles/graph3d.css:12,229`).
- ✓ Page content clears the tab bar and batch strip (`styles/parts.css:387-389`).
- ✓ `GraphInspector` node positions fit its fixed viewBox (`components/inspector/GraphInspector.tsx:30-31,119`).
- ✗ The projection always centres on the full canvas (`components/graph3d/scenarios.ts:586-590`), presets are fixed (`screens/Graph3D.tsx:20-24`), and the drawer covers the right 266px (`styles/graph3d.css:144-148`). In Bank Run, ISO view:
  - 1024×600 stage: node U8 lands at x ≈ 857, but the drawer starts at x = 758.
  - 390×420 stage: U8 lands at x ≈ 419, outside the canvas.

**Fix:** pass `F` (from `freeRect` in `camera.ts`) to `projectPoint` in place of `width, height`. Recompute `distance` on scenario, preset, resize and drawer changes. Manual zoom wins until the next one.

## 5. Line up the prices

**Formula:** parallel cards share row tracks: `grid-template-rows: subgrid; grid-row: span 4`. If subgrid is unavailable, reserve `min-height: calc(lines * line-height)` for the title and hint. Amounts use `tabular-nums`.
**Maps to:** Move `.mode-card`, `VisualValue`, `Orderbook`, telemetry.

- ✓ Balance rows share fixed name and amount columns (`components/value/visual-value.css:14`).
- ✓ Order book header and rows use the same template (`styles/app/balances-and-orderbook.css`).
- ✗ Move cards stack title, hint and amount in independent flex columns (`styles/parts.css:327-330`, `screens/Move.tsx:294-305`). Hints differ in length (`screens/Move.tsx:53-55`), so each extra wrapped line drops that card's amount by 16.8px.

```css
.mode-grid.places > .mode-card { display: grid; grid-template-rows: subgrid; grid-row: span 4; row-gap: var(--s1); }
```

`.wallet-finances` and `.balance-part` (`styles/home.css:8-9,19-26`) have no TSX user in `ui/src/`. Do not copy them as a pattern.

## 6. Keep each night together

**Formula:** `x(t) = (t - spanStart) / (spanEnd - spanStart)`. The origin is the start of the event, not midnight. Lists of single moments group by the person's local calendar day.
**Origins:** dispute = its start; loan = `openedAt`; batch = first queued operation; activity = local day.

- ✓ Ranges use local calendar dates, which survive clock changes (`runtime/financial/activity-filters.ts:67-83`).
- ✓ Rows sort by time and group by local day (`runtime/financial/movement-projection.ts:430`, `screens/Activity.tsx:171-181`).
- ✗ Pages of 200 rows can cut a day in two, and the next page repeats its heading as if it were complete (`screens/Activity.tsx:23,46,177`). **Fix:** store the last day title with each cursor; when the first heading matches it, print `{day} · continued`.
- ✗ The CSV file name uses the UTC date while the screen uses the local one (`components/history/export.ts:7`). **Fix:** `new Date().toLocaleDateString('en-CA')`.

## 7. Show each round

**Formula:** a round cap adds `strokeWidth / 2` of arc length at each end. Trim each end by `capDeg = (strokeWidth / 2 / r) * 180 / PI`, plus half the visible gap. If the arc is shorter than both trims, use `butt` caps; never drop the segment.
**Maps to:** `BoardQuorumDonut`, `HoldConfirmButton`, any future progress ring.

- ✗ Donut seats (`components/ownership/BoardQuorumDonut.tsx:64,70-71,79,103-104`): r = 58 and stroke 12 give `capDeg` = 5.93°. Only 1.25° is trimmed per end, so neighbours overlap by about 9.5 units instead of showing a 2.5° gap.
- ✗ Quorum arc (`components/ownership/BoardQuorumDonut.tsx:84,109`): r = 71 and stroke 3.5 overstate each end by 1.41°.
- ✗ Hold ring (`components/HoldConfirmButton.tsx:186-187`): r = 6 and stroke 2 make the ring look closed at 94.7%, before the action fires. **Fix:** `strokeLinecap="butt"`.
- ✓ The Graph 3D grace arc uses the canvas default, `butt` (`components/graph3d/MonochromeGraph3D.tsx:350`).

```ts
const capDeg = (stroke: number, r: number): number => ((stroke / 2 / r) * 180) / Math.PI;
const trim = gapDeg / 2 + (directors.length > 1 ? capDeg(12, ringR) : 0);
const round = shareDeg > 2 * trim;         // strokeLinecap={round ? 'round' : 'butt'}
const edge = round ? trim : gapDeg / 2;    // arcPath(cx, cy, ringR, cursor + edge, cursor + shareDeg - edge)
// Quorum arc: trim both ends by capDeg(3.5, majorityR) unless threshold === total.
```

## 8. Line up the eyes

**Formula:** in the 32-unit mark box, optical size `s = sqrt(width * height)` including strokes. Target `s = 18 ± 2`; correct with `scale(18 / s)` around (16, 16). Align by visual mass, not by bounding box. Mark sizes are 20, 24, 32 or 40; corner badges are exempt.
**Maps to:** `Identicon`, `CoinMark`, `TokenMark`, `NetworkMark`, `EntityMark`.

- ✓ Identicons fill 76% of the circle at all four sizes (`styles/identicon.css:8-15`).
- ✓ Names align to the middle of their picture (`styles/identicon.css:18-19`).
- ✗ Glyph sizes vary (`components/Marks.tsx:53-87`). Outside the target: NEAR 13.7, SOL 15.0, XMR 15.4, USDC 21.1. Inside: USDT 16.4, XLNC 16.4, ETH 17.7, TRX 18.0. The others were not measured.
- ✗ The default mark is 34, beside 32px identicons (`components/Marks.tsx:132,143,176`; used at `screens/Lending.tsx:490,507`). **Fix:** default to 32.
- ✗ Picker tokens are 28 and entities 32 (`components/choices.tsx:8`). Activity zooms both by 0.75, giving 21 and 24 in neighbouring filters (`styles/activity.css:11`). **Fix:** `MARK = 32`.

## 9. Give QR codes space

**Formula:** for `N` modules shown at width `W`, one module is `m = W / (N + 8)` and the quiet zone is exactly `4m` on every edge. The image owns the zone; the frame adds no padding and no second background.
**Maps to:** `useQrCode`, `Receive`, the `BoardConsent` transfer.

- ✓ `margin: 4` is baked into every code (`components/use-qr-code.ts:15`), including board transfers (`components/ownership/BoardConsent.tsx:33`).
- ✗ `.qr` adds 12px more padding (`styles/app/gate.css`), so Receive shows more than 4 modules. The frame (`#ffffff`, or `#f1eee7` in dark) also differs from the image's `#f6f7f4`, which leaves a visible seam (`styles/app/gate.css`).

```css
.qr { padding: 0; overflow: hidden; }   /* app/gate.css */
.qr img { border-radius: 0; }           /* app/gate.css */
.receive-qr { min-height: 200px; }      /* wallet/receive.css */
```

## 10. Keep the bag centered

**Formula:** `c = (1/n) * sum(position[i])`, then project `R(yaw, pitch) * (p - c)`. Compute `c` once per scenario or topology, so playback and selection never move the pivot.
**Maps to:** `projectPoint` / `freeRect` (`camera.ts`), `MonochromeGraph3D`, the floor grid.

- ✗ Points rotate around the world origin (`components/graph3d/scenarios.ts:581-584`). Actual centroids:
  - Bank M&A: (1.54, 0.50, −0.22) (`scenarios.ts:401-405`). The scene swings about 100px each way on a 720px-high stage.
  - Cross-jurisdiction: (−0.70, 0.05, 0.05) (`scenarios.ts:332-335`).
  - Live mode with one Account: (1.70, 0.13, 0) (`screens/Graph3D.tsx:66,78`).
- ✓ Bank Run and multihop are already centred on x and z.

**Fix:** add `target: Vec3` to `projectPoint` and subtract it before rotation. Pass the same target at all call sites, and centre the grid on `c.x, c.z`. Ship together with rule 4.

## Reviewer checklist

Report each item as pass or fail with `file:line`. Check rendered items at 390px and 1024px or wider, in light and dark.

- [ ] **1** Sidebar icon centres share one x, labels share one x, and trailing items share one right edge (±0.5px).
- [ ] **2** No spline can leave the range of its neighbouring samples; balances use steps.
- [ ] **3** Every nested corner with `padding < outerRadius` equals `outerRadius - padding`.
- [ ] **4** With the drawer open and closed, every node and label is inside the free area in ISO, TOP and SIDE.
- [ ] **5** Amounts in one card row share a baseline when one title or hint wraps.
- [ ] **6** Spans start at their event; split days say "continued"; file dates match the screen.
- [ ] **7** Every `strokeLinecap="round"` on a data arc has a `capDeg` trim; small segments stay visible.
- [ ] **8** Marks use 20, 24, 32 or 40, and new glyphs have `s` between 16 and 20.
- [ ] **9** `margin: 4`, no frame padding, one background, and a real phone scans it in dark mode.
- [ ] **10** A full yaw turn keeps the projected centroid at the centre of the free area (±1px).

Start with `rg -n "strokeLinecap|margin:|size = |curve|projectPoint\(" ui/src`.
