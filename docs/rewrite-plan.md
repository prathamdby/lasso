# Lasso v2: Ground-Up Rewrite Plan

Status: PLANNED, revision 3. Supersedes revision 2 and resolves every finding of the GPT-6.2 Astra peer review (`NEEDS REVISION`) and the Chief-of-Staff review (index in Appendix A). Planning only; no product code changes yet.
Baseline: `main` at `2e9613a`, 64/64 tests passing (`node --test test/*.test.js`).

This plan is written to be executed by humans and agents in reviewable milestones. Every decision cites its evidence: a file and line in this repo, a test, a Doop artifact, or a primary external source. Where evidence is missing, the decision is listed under Assumptions and gated by a Phase 0 check with a stated fallback.

### Locked decisions (user)

| ID | Decision | Consequence in this plan |
|---|---|---|
| L1 | **Stitch-only full page on Chromium. `debugger` is removed completely.** Chromium flags `debugger` with `kFlagCannotBeOptional` (`chrome/common/extensions/permissions/chrome_api_permissions.cc`), so it cannot be an optional permission. | No `debugger` in any manifest, no debugger-protocol module or engine, no one-pass switch in the popup, no `vh` probe or lazy preload. Firefox keeps its one-pass `captureVisibleTab({ rect })` engine, which needs only `activeTab`. |
| L2 | **Manual browser QA only. Toolchain stays WXT + Solid 1.9** (`@wxt-dev/module-solid`, `delegateEvents: false`), Bun, Vitest, Ultracite. No Playwright. | Browser checks are scripted manual checklists; saved outputs are verified by a file checker (`scripts/verify-capture.ts`) that never drives a browser. |
| L3 | Permissions: `activeTab`, `scripting`, `downloads`, `clipboardWrite`, `storage` (+ `offscreen` on Chrome). No host permissions, no content scripts. | §7.2. |
| L4 | UI follows Doop canvas `xb8YqWqWZz`, page `Redesign v2` (`nPHrK4-IPD`). | §10, with deliberate deltas listed in §4.2 (V1–V4). |

---

## 0. Executive summary

**Shape: Lasso v2 is a set of information-hiding modules (Parnas 1972) arranged in an acyclic "uses" hierarchy with no upward edges, rewritten all at once (Bun 2026) with no bridge code, where every browser quirk lives behind one narrow adapter and every acquired resource is owned by a `Scope` that releases it exactly once.**

What changes for users:

1. **Zero idle cost.** No `content_scripts`, no `<all_urls>`, no tab warming, no in-page hotkey script. The overlay is injected only when the user presses the toolbar button or the shortcut.
2. **Pixels stay in the background.** Decoding, cropping, stitching, and encoding run in the background context. The page exchanges control messages; pixel bytes reach a page only through one bounded byte channel, used by the click-armed clipboard fallback and by Safari Save (§8.7).
3. **Copy survives Alt-Tab.** Chrome 157+ writes from the service worker, Firefox writes from its background page with `browser.clipboard.setImageData`. Older Chromium and Safari use a `ClipboardItem` promise armed inside the click handler, kept alive by capture liveness rather than a fixed timeout.
4. **No silent truncation, no 32,767 px ceiling.** How much of the page is captured is decided by a coverage planner bounded by grab count and output policy, not by canvas limits. PNG streams into one file whose height is known only at the end; JPEG/WebP split into parts; any early stop shows a notice.
5. **Smaller permission footprint.** No `debugger`, so no debugging infobar and no scary install warning. Chromium full page is the stitch engine; its cost is measured in M5.
6. **Redesign v2 UI** in SolidJS inside a closed Shadow DOM, including the Agentic Capture Loader and the bottom-docked capture HUD of Doop frames 07a/07b.

What research changed compared to earlier drafts (details in §2):

- Firefox `tabs.captureTab` needs `<all_urls>`, so it is unusable. `captureVisibleTab({ rect })` renders off-viewport regions with only `activeTab`; its `resetScrollPosition` option is honored only for privileged Mozilla add-ons, and restricted content comes back as a 1×1 placeholder. The Firefox engine is built around both facts.
- Firefox content scripts cannot write `adoptedStyleSheets` through Xray wrappers before Firefox 153 (bug 1751346); the documented workaround is pushing onto the unwrapped array (bug 1827104 comment 7). Firefox `MessageSender.documentId` also arrives only in 153, above our 128 ESR floor.
- Firefox reserves `Ctrl+Shift+S` for its own screenshot tool, and Edge reserves it for Web capture, so the shortcut is per browser and the UI always shows the actual binding.
- Canvas encoders silently fall back to PNG for unsupported types, so the encoded blob's real MIME drives file extension and labels.
- `:host { all: initial !important }` in the shadow sheet beats any outer `!important`, including the host's own inline style, so capture hiding must live in the same shadow sheet.
- The recon claim "capture-chrome hiding waits 10 rAFs" is wrong: `waitForPaint` waits 2 frames ([selection-ui.js:777](/home/prathamd/Browser%20Extensions/lasso/selection-ui.js:777), [selection-ui.js:827](/home/prathamd/Browser%20Extensions/lasso/selection-ui.js:827)). The 10-frame loops settle scrolling, a different concern.

---

## 1. Assumptions

| # | Assumption | Why it is safe or how it is checked |
|---|---|---|
| A1 | Minimum Chrome is **120** (`minimum_chrome_version`). | Needs offscreen (109), extension API calls resetting the SW idle timer (110), and port messages resetting it (114). 120 is the oldest version we commit to test (external gate, §12.1). |
| A2 | Minimum Firefox is **128 ESR** (`strict_min_version`). | `captureVisibleTab` with `activeTab` only from 126 (MDN), `ClipboardItem` on by default from 127. Features that arrive later are not used or are adapted: `MessageSender.documentId` (153) is not used (§8.1); `adoptedStyleSheets` through Xrays (153) has a 128–152 branch (§8.1). |
| A3 | Safari is best effort via `xcrun safari-web-extension-converter` on macOS, MV3, no store submission. | Safari has no reliable `browser.downloads`, so saves use an in-page anchor download (§8.7). This machine has no Safari or `xcrun`: Safari is built and unit-tested here and verified on a macOS machine (§12.1). |
| A4 | Full-page capture scrolls only `window`, not inner scroll containers. | Legacy limitation ([content.js](/home/prathamd/Browser%20Extensions/lasso/content.js)). Non-goal (§15). |
| A5 | New code lands on `main` in milestone PRs as a dormant tree (`entrypoints/`, `src/`, `tests/`, `scripts/`). Legacy files stay untouched and shippable until M5 deletes them in one commit. | Reviewable PRs without bridge code. WXT writes its manifest under `.output/`, so the legacy root `manifest.json` does not interfere. Ultracite ignores the legacy files until M5 (§7.4). |
| A6 | `happy-dom` (dev only) for DOM unit tests. | No runtime dependency. |
| A7 | Ultracite is pinned to **`ultracite@8.3.1`** for every invocation (`--version`, `init --help`, `init`, `check`, `fix`, `doctor`). `--agents droid` is an accepted agent id. | Verified in the Ultracite setup docs (https://www.ultracite.ai/docs/setup). `init --help` output from the pinned version is still pasted into the M1 PR. |
| A8 | Download filenames stay `screenshot.<ext>` (parts: `screenshot-1of3.jpg`), where `<ext>` follows the encoded blob's actual MIME type. | Legacy naming ([capture-pipeline.js](/home/prathamd/Browser%20Extensions/lasso/capture-pipeline.js) `FORMAT_EXT`); MIME rule in §8.5. |
| A9 | Browser QA is manual (locked L2). Automated checks may inspect files that manual runs produce; nothing automates a browser. | `scripts/verify-capture.ts` decodes a saved PNG and checks dimensions, row markers, and palette (§11.6). |
| A10 | **Machine reality.** This machine has **Chromium 158.0.8127.88**, Node **v26.13.1**, Bun **1.4.3**, and **no Firefox, no Safari, no `xcrun`**. | Every browser gate is labeled **Local** (run here on Chromium 158) or **External** (built, manifest-checked, and unit-tested here; live verification on Firefox 128 ESR/release and macOS Safari machines). §12.1, §13 M5. |

---

## 2. Research that shaped this plan

### 2.1 How large rewrites succeed

| Source | Lesson | Where it lands in this plan |
|---|---|---|
| Bun, "Rewriting Bun in Rust" (bun.com/blog/bun-in-rust, 2026) | Do it all at once; incremental rewrites leave temporary code. Write a porting guide and a lifetimes table before code. Trial run on 3 files first. Language-independent test suite as the oracle. Split-context adversarial review. Reject workarounds that need a paragraph-long comment. | §4 contracts, §9 lifetime matrix, §11 workflow, M1 as the trial slice. |
| TypeScript 7 native port (Hejlsberg) | "Port, not rewrite": keep structure and logic so results stay identical. | Pure modules (`geometry`, fixed-element treatment, pick heuristics) are ported line for line and verified by a differential test against the legacy file. |
| fish 4.0, "The Fish of Theseus" | Keeping the old structure made mistranslations easy to find. | Same port discipline; legacy stays runnable until cutover. |
| Joel Spolsky, "Things You Should Never Do" | Rewrites throw away accumulated bug fixes. | §4.1 lists every legacy behavior that encodes a past fix as a named invariant with a test owner; §11.5 checks ownership mechanically. |
| Parnas 1972 | Decompose by secrets; hide data structures, control-block formats, and processing order; the uses-hierarchy is a partial order. | §5 module table and ownership table, §6 hierarchy rules. |

### 2.2 Platform facts verified at the source

| Fact | Source | Consequence |
|---|---|---|
| Chromium marks `debugger` with `kFlagCannotBeOptional`. | `chrome/common/extensions/permissions/chrome_api_permissions.cc` | It cannot be optional. Locked L1 removes it. |
| Firefox `tabs.captureTab` schema requires `<all_urls>`. | `browser/components/extensions/schemas/tabs.json` | Not callable under L3. |
| Firefox `captureVisibleTab(windowId, options)` checks `activeTab`, then `tab.capture(context, zoom, options)` calls `drawSnapshot(rect, scale * zoom, "white", { resetScrollPosition })`. `resetScrollPosition` is honored only when `!context.extension.restrictSchemes` (privileged Mozilla add-ons). For system-principal or other-extension documents, a `rect` capture returns `BLACK_1PX_PNG` / `GRAY_1PX_JPEG`. | `toolkit/components/extensions/parent/ext-tabs-base.js` (`capture()`, mozilla-firefox/firefox `main`) | One-pass Firefox capture works with `activeTab`. Always pass `format: "png"`; never pass `scale` (zoom would apply twice). We cannot reset scroll in the privileged renderer, so fixed/sticky elements render at the page's current scroll state (§8.4). Every returned image's size is validated; a 1×1 or wrong-size image means the engine declines (§8.4). 128 ESR behavior is verified in P0-4. |
| Chrome `captureVisibleTab` allows 2 calls/second per extension. | Chrome tabs reference; Trilium PR #12023 (≥550 ms) | One global pacer, spacing measured from completion (D4). |
| Chrome 157 lets extension service workers call `navigator.clipboard.write` with `clipboardWrite`; 157 stable shipped 2026-11-03. | MDN "Interact with the clipboard", chromestatus | SW clipboard is the main Chrome path, chosen by feature detection. |
| Firefox `browser.clipboard.setImageData(imageData: ArrayBuffer, imageType: "png" or "jpeg")`, under `clipboardWrite`, works from the background page without document focus. | MDN `clipboard.setImageData` | Firefox clipboard path (§8.6). Live check P0-3 (External). |
| Safari supports `clipboardWrite` only in extension contexts, not content scripts. | MDN "Interact with the clipboard" | Safari copy uses the click-armed promise. |
| Chrome stops an extension SW after 30 s without events or API calls, and also when a single event or API call takes longer than 5 minutes. API calls (110+) and port messages (114+) reset the idle timer. | Chrome "Extension service worker lifecycle" | No artificial keepalive during work; work is many short calls; a heartbeat exists only in the error-hold state (§8.6, §8.8). |
| Offscreen documents get only the `chrome.runtime` extension API (no `downloads`). Reason `BLOBS` allows `URL.createObjectURL`. | Chrome offscreen reference | The SW owns `downloads.download` and `downloads.onChanged`; the offscreen document only turns a Blob into an object URL (§8.8). |
| Chrome runtime messaging is JSON and rejects messages over 64 MiB. | Chrome messaging docs | Pixel bytes cross runtime messaging only in the framed byte channel (§8.7). |
| Firefox added `runtime.MessageSender.documentId` in 153. | MDN `runtime.MessageSender` | Not usable at 128. Sessions bind on `(tabId, frameId 0, port, documentNonce)` (§8.1). |
| Firefox applies page CSP to `<style>` inserted by content scripts. | Bugzilla 1267027 | Overlay styles use constructable stylesheets. |
| Before Firefox 153, content scripts cannot assign or push to `adoptedStyleSheets` through Xray wrappers ("Accessing from Xray wrapper is not supported"). Comment 7 (Rob Wu): push onto `shadow.adoptedStyleSheets.wrappedJSObject`. Fixed for content scripts by bug 1751346 (ObservableArray Xray support, target milestone 153). | Bugzilla 1827104 c7, 1751346 | Firefox 128–152 adapter branch, selected by probe (§8.1). |
| `@font-face` inside a shadow root is ignored. | crbug 41085401 | Fonts register through `document.fonts.add(new FontFace(name, arrayBuffer))` (§8.10). |
| `convertToBlob` / `toBlob` return `image/png` when the requested type is unsupported. | HTML spec, "serialization of a bitmap as a file" | Always read `blob.type`; extension and labels follow it (§8.5). |
| An open modal `<dialog>` makes content outside it inert ("blocked by a modal dialog"). Whether a manual popover shown later, outside the dialog's subtree, stays interactive is not assumed. | HTML spec | P0-11 tests real click, Tab, Esc, and focus; placement adapter (§8.12). |
| WXT builds Firefox and Safari as MV2 unless told otherwise; `manifestVersion: 3` in config or `--mv3` on the CLI selects MV3. | WXT docs, "Targeting different browsers" | Config pins MV3; scripts also pass `--mv3`; manifest test asserts `manifest_version: 3` per target (§7). |
| WXT 0.21 exposes storage at `wxt/utils/storage`. | WXT 0.21 API reference | `src/settings.ts` imports from there. |
| `@wxt-dev/module-solid` 1.1.4 passes `solid.vite` to `vite-plugin-solid` 2.x and does not pin the app's `solid-js`. Solid 1.x delegates events from `document`. | `packages/module-solid/modules/solid.ts`; Solid PR #3522 | `delegateEvents: false`; `solid-js` pinned to an exact 1.9.x in `package.json`. |
| WXT `createShadowRootUi` injects `<style>` text and a document-level `<style>` for `@font-face`. | `packages/wxt/src/utils/content-script-ui/shadow-root.ts` | We write our own host (§8.1). |
| WXT runs unlisted scripts injected with `scripting.executeScript({ files })` and returns `main`'s value. | WXT scripting guide | Overlay is `defineUnlistedScript`. |
| Firefox binds `Ctrl+Shift+S` (`Cmd+Shift+S` on macOS) to its screenshot tool; Edge binds `Ctrl+Shift+S` to Web capture. | Firefox and Edge keyboard shortcut references | Per-browser suggested keys; UI reads the real binding from `commands.getAll()` (§7.2). |
| GoFullPage and the Trilium clipper split very long captures into parts at browser image limits. | GoFullPage FAQ, Trilium PR #12023 | JPEG/WebP parts (§8.5). |
| WebP caps each dimension at 16,383 px. | libwebp limits | WebP parts ≤ 16,383 rows; wider output falls back to PNG with a label. |

---

## 3. Layer map

```text
Level 5  entrypoints/        background.ts · overlay.ts · popup/ · offscreen/                 (wiring only)
Level 4  src/ui/             state/overlay-model · components · overlay views · popup views · copy
Level 3  src/capture/        coordinator · select · engines/{visible,stitch,firefox-rect} · delivery
         src/image/          compositor · encode
Level 2  src/page/           agent · metrics · style-ledger · fixed-elements · pick · chrome-visibility · input
         src/ui/host/        host · style-adopter · fonts · placement · trusted-html (only if P0-10 needs it)
Level 1  src/platform/       capabilities · tab-capture · pixels · injector · downloads · clipboard · action-status
         src/protocol/       envelope · ops · channel · bytes · offscreen
         src/settings.ts
Level 0  src/core/           geometry · coverage · output-plan · coords · scope · steps · pacer · modifiers · failure
         src/image/png/      png-stream · crc32
```

Roles: every module is NEW. The pure logic of `geometry.js`, `fixed-elements.js` treatment, and `selection-ui.js` pick heuristics is PORTED (same behavior, new home). Every legacy file is DELETED at cutover (M5).

---

## 4. Upfront contracts

### 4.1 Behavioral invariants (must hold after the rewrite)

Each invariant has a test owner, tagged `[In]` in the test title and checked by the invariant ownership check (§11.5).

| ID | Invariant | Legacy evidence | Test owner |
|---|---|---|---|
| I1 | Clipboard copies are always lossless PNG, whatever `format` is. | `outputFor` [capture-pipeline.js:43](/home/prathamd/Browser%20Extensions/lasso/capture-pipeline.js:43) | `delivery.test.ts` |
| I2 | JPEG output paints `#ffffff` under transparent pixels. | `fillJpegBackdrop` [capture-pipeline.js:64](/home/prathamd/Browser%20Extensions/lasso/capture-pipeline.js:64) | `encode.test.ts` |
| I3 | Fixed/sticky treatment: sticky → release, fixed first seen after scroll → hide, scrim ≥85% → hide, bottom-anchored → hide, else pin. | `treatmentFor` [geometry.js:163](/home/prathamd/Browser%20Extensions/lasso/geometry.js:163) | 64 ported tests |
| I4 | Inline styles Lasso writes are restored **semantically**: for each property Lasso wrote, the original value and priority (`getPropertyValue` / `getPropertyPriority`) come back, or the property is removed if it was absent; restore runs once, in reverse order, with margins as longhands; properties Lasso never wrote, including ones the page changes during the capture, are left alone. | `PINNED_PROPERTIES` [fixed-elements.js:16](/home/prathamd/Browser%20Extensions/lasso/fixed-elements.js:16), `releaseFixedElements` [fixed-elements.js:304](/home/prathamd/Browser%20Extensions/lasso/fixed-elements.js:304) | `style-ledger.test.ts`, `fixed-elements.test.ts` |
| I5 | Stitch pins after every scroll (navbars that turn fixed later). | [background.js:682](/home/prathamd/Browser%20Extensions/lasso/background.js:682) | `stitch.test.ts` sequence assertion |
| I6 | One-pass render chunks (Firefox `rect`) are ≤ `maxChunkDevicePx`, land on whole device pixels, and every returned image's pixel size is validated before drawing. | `CDP_CHUNK_MAX_DEVICE_PX` [background.js:8](/home/prathamd/Browser%20Extensions/lasso/background.js:8), `pngSize` [background.js:448](/home/prathamd/Browser%20Extensions/lasso/background.js:448) | ported `screenshotChunks` tests + `firefox-rect.test.ts` |
| I7 | Overlay pixels are hidden and **2 animation frames** pass before any hidden grab. | `waitForPaint` [selection-ui.js:777](/home/prathamd/Browser%20Extensions/lasso/selection-ui.js:777) | `chrome-visibility.test.ts` |
| I8 | Pick heuristics: media first, skip layout shells, promote tiny inline tags up to 2 levels; min selection 12 px; drag threshold 4 px. | `resolvePickTarget` [selection-ui.js:481](/home/prathamd/Browser%20Extensions/lasso/selection-ui.js:481) | `pick.test.ts` |
| I9 | Shift+click unions elements; a manual resize clears picks and resets inset. | `startResize` [selection-ui.js:1060](/home/prathamd/Browser%20Extensions/lasso/selection-ui.js:1060) | `overlay-model.test.ts` |
| I10 | 8-zone resize with pointer capture and an anchored active edge; `resizeRect` math unchanged. | [geometry.js:208](/home/prathamd/Browser%20Extensions/lasso/geometry.js:208), [docs/windows-resize-behavior.md](/home/prathamd/Browser%20Extensions/lasso/docs/windows-resize-behavior.md) | ported tests |
| I11 | Full page: no crop unless the user resized; a resized crop is relative to the scroll at capture time. | `skipCrop` [selection-ui.js:90](/home/prathamd/Browser%20Extensions/lasso/selection-ui.js:90) | `overlay-model.test.ts` |
| I12 | Lazy pages: the coverage bound only grows; stop at 500 grabs (repair grabs included). The 1.25× / 8-viewport growth allowance applies only where a canvas is preallocated (first JPEG/WebP part). | `plannedCanvasHeight` [geometry.js:22](/home/prathamd/Browser%20Extensions/lasso/geometry.js:22), [background.js:6](/home/prathamd/Browser%20Extensions/lasso/background.js:6) | ported tests + `coverage.test.ts` |
| I13 | Every exit path restores scroll, root scroll styles, fixed elements, and capture hiding; the host is never left hidden. | `abortCapture` [background.js:342](/home/prathamd/Browser%20Extensions/lasso/background.js:342) | cancellation sweep (§11.3) |
| I14 | Esc cancels at any point; Ctrl/Cmd+C copies and Ctrl/Cmd+S saves in a locked selection, including while focus is inside the overlay. | `onSelectionKeyDown` | `modifiers.test.ts`, `input.test.ts` |
| I15 | Truncation is always reported, never silent. | [capture-pipeline.js:264](/home/prathamd/Browser%20Extensions/lasso/capture-pipeline.js:264) | `coverage.test.ts`, `output-plan.test.ts` |
| I16 | All 64 existing geometry tests pass, none skipped, renamed, or deleted. | [test/geometry.test.js](/home/prathamd/Browser%20Extensions/lasso/test/geometry.test.js) | `tests/core/geometry.test.ts` + legacy-title list (§11.5) |
| I17 | No Lasso pixel appears in any capture: a grab is either hidden (shadow-sheet rule, 2 frames) or, for HUD-visible stitch grabs, contributes only rows outside the measured HUD band. | new | `chrome-visibility.test.ts`, `coverage.test.ts`, `fullpage-40k.test.ts`, shutter fixture (§11.6) |
| I18 | Stitch coverage writes every document device row in `[start, end)` exactly once, in order, with no gaps. | new | `coverage.test.ts` (matrix + property test) |
| I19 | Output dimensions are exact: PNG `IHDR.height` equals rows written; width equals the planned output width. | new | `png-stream.test.ts`, `fullpage-40k.test.ts` |
| I20 | Output MIME, file extension, and done label agree with the encoded blob's actual `type`; parts never mix types. | new | `encode.test.ts`, `delivery.test.ts` |
| I21 | A stale run never touches a newer one: every page op carries its `CaptureId`; the page ignores ops for any id other than its current one. | new | `agent.test.ts`, `coordinator.test.ts` |
| I22 | Each encoded output has exactly one delivery lease, released exactly once. | new | `delivery.test.ts` |

### 4.2 Explicit deltas (intended behavior changes)

| ID | Legacy | v2 | Reason |
|---|---|---|---|
| D1 | Centered resize on `Alt` **or** `Ctrl`; tooltip says Alt ([selection-ui.js:1084](/home/prathamd/Browser%20Extensions/lasso/selection-ui.js:1084)). | **Ctrl** centers on Windows/Linux, **Option** on macOS; Shift keeps aspect; both combine. | Microsoft's resize convention (`docs/windows-resize-behavior.md`); Alt opens the window menu on Windows. Lives in `core/modifiers.ts`. |
| D2 | Recon says hiding waits 10 frames. | No change: 2 frames (I7). | Correcting the record. |
| D3 | Chromium full page renders through the debugger protocol with a debugging infobar; `debugger` is required ([manifest.json:13](/home/prathamd/Browser%20Extensions/lasso/manifest.json:13)). | Chromium full page is the stitch engine only. `debugger` is in no manifest. | Locked L1. Visible cost: Chromium full page is slower (measured in M5 against the P0-16 baseline). |
| D4 | `captureVisibleTab` gap 600 ms start-to-start ([background.js:16](/home/prathamd/Browser%20Extensions/lasso/background.js:16)). | Next call starts ≥500 ms after the previous call **resolves**; one global pacer; one retry after 550 ms on a quota error. | Always satisfies 2/s; saves ~100 ms per grab. |
| D5 | Content scripts on `<all_urls>` at `document_start`, tab warming, in-page hotkey ([background.js:105](/home/prathamd/Browser%20Extensions/lasso/background.js:105), `hotkey.js`). | On-demand injection only; shortcut through `commands` only. | Zero idle memory; no host permission. |
| D6 | Crop/encode in the content script; PNG data URLs cross IPC twice per slice. | Crop/stitch/encode in the background. | Speed, memory, 64 MiB limit. |
| D7 | Copy runs `navigator.clipboard.write` in the page long after the gesture; fails on focus loss. | Background clipboard (Chrome 157+ SW, Firefox `setImageData`) or click-armed promise (older Chromium, Safari); error HUD keeps the PNG for `Save PNG`. | Fixes the Alt-Tab failure. |
| D8 | Lazy preload scroll (up to 2 s + 3 s) and `vh` freeze before debugger renders ([content.js:8](/home/prathamd/Browser%20Extensions/lasso/content.js:8), [background.js:14](/home/prathamd/Browser%20Extensions/lasso/background.js:14)). | Removed. Stitch triggers lazy content by scrolling and only grows its bound (I12). Neither stitch nor Firefox `rect` renders resize the viewport (P0-4 checks a `100vh` hero). | Removes up to 5 s and a viewport resize. |
| D9 | No guard against scroll snapping, smooth scrolling, or scroll anchoring (no such handling in legacy). | During full page, `documentElement` and `body` get `scroll-behavior: auto`, `scroll-snap-type: none`, `overflow-anchor: none` (all `!important`) through the style ledger, restored semantically (I4). | These move the page away from requested offsets and cause seams (§8.3). |
| D10 | Stitch output includes the scrollbar column. | Output width is the layout viewport (`documentElement.clientWidth`), offset for RTL scrollbars. | Clean, consistent output. |
| D11 | Full page stops at the single-canvas limit (32,767 rows or area 268,435,456) with a notice ([geometry.js:5](/home/prathamd/Browser%20Extensions/lasso/geometry.js:5)). | Coverage is bounded by grab count and output policy, not canvas limits; PNG streams one file; JPEG/WebP split into parts (§8.4, §8.5). | No forced loss. |
| D12 | Inset is a 0–100 number input. | Segmented `0 · 8 · 16 · 24`, remembered (`insetPx`). | Redesign v2. |
| D13 | Quick preview is a full-screen dim screen with corner actions. | Top-center 36 px capsule at `top: 76px`; hover-pick and drag-to-draw stay live behind it. | Redesign v2. |
| D14 | Restricted pages show only a red badge. | Popup explains and offers a direct visible-area capture where the browser allows it (§8.9). | Better failure UX. |
| D15 | Firefox has no special full-page path. | Firefox one-pass via `captureVisibleTab({ rect })` if P0-4 passes, else stitch. | §2.2. |
| D16 | Errors and truncation use a 4 s text notice. | Capture HUD docked bottom-center at `bottom: 24px` (Doop 07a/07b) with running, done, and error states; `Notice` for truncation and parts. | Redesign v2. |
| D17 | `Ctrl+Shift+S` everywhere. | Chrome, Edge, Safari suggest `Ctrl+Shift+S` / `Command+Shift+S`; Firefox suggests `Alt+Shift+S` (Option+Shift+S on macOS). The popup and quick preview show the real binding from `commands.getAll()` and offer "Set shortcut" when unbound. | Firefox reserves `Ctrl+Shift+S`; Edge may leave it unassigned. |
| D18 | Copy on `http://` pages fails inside the page. | On the click-armed strategy, an insecure page skips the clipboard attempt and goes straight to the error HUD (`Clipboard blocked`, `Save PNG` focused) with the PNG retained. Background strategies are unaffected. | `navigator.clipboard` is absent in insecure contexts. |

Deliberate deltas from Doop `Redesign v2`:

| ID | Doop | v2 | Reason |
|---|---|---|---|
| V1 | Popup frames 02/03: Group 2 has the `Format` row and a second row with the one-pass full-page switch. | Group 2 contains only `Format  PNG · JPEG · WebP`. | Locked L1 removes the engine that switch controlled. |
| V2 | Error HUD has one primary action. | On the click-armed strategy in a secure context, a ghost `Copy C` retry sits next to the primary `Save PNG S`. | A fresh click is a new user activation, the only way to retry a blocked page write. |
| V3 | HUD visible during every capture. | During Firefox one-pass renders the HUD is hidden; the toolbar badge shows chunk progress; the HUD returns at `Encoding…`. | A visible host would be rendered into the snapshot. |
| V4 | Shortcut chips show `Ctrl Shift S`. | Chips show the real binding per browser (D17). | Firefox and Edge conflicts. |

### 4.3 Porting guide (the `PORTING.md` equivalent)

- **IIFE + `window.Lasso*` global** → ES module with named exports. No globals except one in the overlay entry (`globalThis.__lassoOverlay`, §8.1).
- **`chrome.*` callbacks** → `browser.*` promises (`wxt/browser`), only inside Level 1 adapters and entrypoint wiring.
- **`LassoMsg` string constants** → nothing outside `src/protocol/`. Callers use typed functions.
- **`activeCaptures` map + `cancelled` flag** → `CaptureRun` with an `AbortSignal` owned by a `Scope`.
- **`try/finally` cleanup chains** → `scope.adopt(...)` at the acquisition site.
- **Sequential `await` loops** → `steps.iterate(state, step, signal)` (§7.4). No `await` inside `for`/`while`.
- **Bit operations** → arithmetic or lookup tables; typed-array wraparound for modulo 256 (§7.4). No bitwise operators.
- **Magic numbers** → named constants in the owning module.
- **Pure helpers** (`geometry.js`, `treatmentFor`, pick heuristics) → ported line for line, typed, no logic edits in the porting commit. Refactors and new exports go in later commits with tests green before and after.
- **Lint disables** → none, ever (§7.4).

### 4.4 `geometry.ts` caller map

`src/core/geometry.ts` is the faithful port of `geometry.js` (I16). Every export is accounted for, so nothing reads as an accidental dead path:

| Export | v2 production caller | Notes |
|---|---|---|
| `stitchCanvasFor` | `output-plan` sizes the first JPEG/WebP part canvas (growth allowance), clamped by the measured part cap. | Legacy constants stay inside the function; `output-plan` takes the minimum with measured limits. |
| `screenshotChunks` | `coverage.planRectChunks` (Firefox one-pass), always called with three arguments: `screenshotChunks(coveredCssHeight, dpr, maxChunkDevicePx)`. | The optional fourth `width` argument is the legacy single-canvas total cap that caused Blocker 2. v2 never passes it, because total coverage is owned by `coverage` with limits from `output-plan`. Its two legacy tests stay as tests of the function's contract. `tests/arch/ownership.test.ts` fails if any `src/**` call passes a fourth argument. |
| `viewportSizedIndices` | **None.** | Its only purpose was the debugger-era `vh` probe (removed, D8). It stays as a tested pure utility so I16 holds, and is listed in `LEGACY_ONLY_EXPORTS`; `ownership.test.ts` fails if any `src/**` module imports it. Deleting it requires a plan change that amends I16. |
| `sliceGeometry` | `coverage` maps an observed scroll offset to the frame's first document device row (`destY`) and visible rows (`srcHeight`). | Same rounding as legacy. |
| `cropRectForStitch` | `coverage` clamps a resized full-page crop to the covered height at the end of a run (I11); a crop that starts below the covered area fails with `nothing-captured`. | |
| `absoluteOffsetFor`, `treatmentFor`, `establishesContainingBlock` | `page/fixed-elements` | |
| `resizeRect` | `ui/state/overlay-model` | |
| `wholePixelUnit` (legacy internal) | `coverage` (scroll targets on the whole-pixel grid) | Exported in a follow-up commit with no logic change, with new tests of its own. |

---

## 5. Module decomposition (Parnas: one secret per module)

| Module (file) | Secret it hides | Narrow public interface | Level | Uses |
|---|---|---|---|---|
| **geometry** `src/core/geometry.ts` | Legacy geometry: growth allowance, whole-pixel grid, resize anchoring, fixed-element thresholds. | Legacy signatures (§4.4) + `wholePixelUnit` | 0 | none |
| **coverage** `src/core/coverage.ts` | Which document device rows each grab or chunk contributes; scroll targets; the HUD-band rule; anomaly detection (gap, stall, backward jump) and repair; the final hidden grab; stop rules (grab cap, row cap, page end, crop bottom). | Stitch: `startStitch(input) → StitchState`, `nextGrab(state) → GrabRequest \| CoverageDone`, `recordGrab(state, observation) → { state, write?: RowSpan }`. One-pass: `planRectChunks(input) → RectChunk[]`. | 0 | geometry |
| **output-plan** `src/core/output-plan.ts` | Output limits and format policy: canvas dimension/area, `BAND_BYTES`, strip size, `PART_BYTES`, `MAX_OUTPUT_DEVICE_ROWS`, `MAX_PNG_COMPRESSED_BYTES`, width cap, WebP 16,383, encoder availability → actual format. | `planOutput({ source, widthDev, format, action, limits, encoders }) → OutputPlan` (height-independent) | 0 | geometry |
| **coords** `src/core/coords.ts` | Coordinate spaces and conversions. | Branded `ViewportRect`, `DocRect`, `DeviceRect`; `toDoc`, `toViewport`, `toDevice`, `union`, `normalize`, `inset` | 0 | none |
| **scope** `src/core/scope.ts` | Cleanup ordering, idempotent shared close, late-acquisition disposal, error aggregation, per-disposer timeout, abort propagation (§9). | `class Scope { signal; defer(fn); adopt(value, dispose, opts?); child(); close(): Promise<void> }`, `withScope(fn)` | 0 | none |
| **steps** `src/core/steps.ts` | How sequential async work runs without `await` in loops. | `iterate(initial, step, signal)`, `sequence(items, fn, signal)` | 0 | none |
| **pacer** `src/core/pacer.ts` | The quota schedule (gap from completion, retry rule, queue skipping of aborted jobs). | `createPacer({ gapMs, retryMs, now, sleep }) → { run(fn, signal) }` | 0 | scope, steps |
| **modifiers** `src/core/modifiers.ts` | Platform mapping of keys and modifiers to intents. | `resizeIntent(event, platform)`, `keyIntent(event, phase)` | 0 | none |
| **failure** `src/core/failure.ts` | Failure taxonomy; which failures allow engine fallback; which offer `Save PNG` vs `Try again`. | `type Failure`, `declined()`, `isFallbackAllowed(f)`, `recoveryFor(f)` | 0 | none |
| **png-stream** `src/image/png/png-stream.ts` | PNG container: signature, IHDR written last, IDAT framing, row filters, zlib via `fflate.Zlib`. | `createPngStream({ width, level }) → { writeRows, rowsWritten, compressedBytes, finish(): Blob }` (§8.5) | 0 | crc32, fflate |
| **crc32** `src/image/png/crc32.ts` | CRC-32 without bitwise operators (byte-lane lookup tables). | `crc32(bytes, seed?) → number` | 0 | none |
| **protocol** `src/protocol/*` | Wire format: port names and versions, envelopes, request ids, session identity (tabId, frameId, port, nonce), `CaptureId` gating, byte framing, SW↔offscreen messages, Chrome/Safari JSON vs Firefox structured clone. | Background: `acceptSessions(onSession)` → `PageSession`; `acceptPopups`; `bytes.send(target, blob, caps)`; `offscreen.makeUrl(blob)`. Page: `connectSession(nonce) → BackgroundLink`; `bytes.receive(...)`. | 1 | scope, steps, failure |
| **capabilities** `src/platform/capabilities.ts` | Browser identity and feature probes, including the encoder probe (actual `blob.type` of a 1×1 JPEG/WebP encode). | `capabilities() → { browser, clipboard: "sw-navigator" \| "firefox-image-data" \| "page-promise", downloads: "offscreen" \| "background-url" \| "page-anchor", rectCapture, encoders, limits }` | 1 | pixels |
| **tab-capture** `src/platform/tab-capture.ts` | How pixels are obtained: pacing, active-tab checks before and after each grab, Firefox `rect` and zoom/scale quirk, PNG forcing, placeholder detection, data URL → Blob. | `captureViewport(tabId, windowId, signal) → Blob`, `captureDocumentRect(tabId, windowId, rect, expected, signal) → Blob` (Firefox only) | 1 | pacer, capabilities, pixels |
| **pixels** `src/platform/pixels.ts` | `createImageBitmap`, `OffscreenCanvas` with `willReadFrequently`, strip readback, `bitmap.close()`, surface release, `convertToBlob` with MIME verification. | `PixelBackend { decode, createSurface(w, h) → Surface { draw, readRows, fill, encode, release } }`; a pure RGBA backend implements the same interface in tests. | 1 | none |
| **injector** `src/platform/injector.ts` | How the overlay enters a tab; restricted-URL classes; injection error classification. | `ensureOverlay(tabId) → { state, nonce } \| Restricted(reason)`, `classifyUrl(url, browser)` | 1 | capabilities, failure |
| **downloads** `src/platform/downloads.ts` (+ `entrypoints/offscreen`) | Blob → file per browser: SW + offscreen object URL on Chrome, background object URL on Firefox, page or popup anchor on Safari; object URL revocation; offscreen lifetime; `downloads.onChanged` reconciliation. | `saveBlob(blob, filename, target) → SaveOutcome` | 1 | protocol, capabilities, scope |
| **clipboard** `src/platform/clipboard.ts` | Which context writes the clipboard; how bytes reach it in the fallback; liveness and stall timeouts. Background and page halves share the module (Parnas: calling sequence and routine together). | Background: `writeImage(blob) → Written \| Blocked`. Page: `armClipboard(captureId, link) → ArmedClipboard \| Unavailable`. | 1 | protocol, capabilities |
| **action-status** `src/platform/action-status.ts` | Badge, title, and clear timer (`setTimeout`, no alarms). | `flag(tabId, failure)`, `progress(tabId, done, total)`, `clear(tabId)` | 1 | failure |
| **settings** `src/settings.ts` | Storage keys, defaults, migration from legacy `lassoFormat`. | `format`, `insetPx` items (`getValue`, `setValue`, `watch`) from `wxt/utils/storage` | 1 | none |
| **page-agent** `src/page/agent.ts` | Dispatch of background page ops; one `PageCaptureScope` per `CaptureId`; stale-id rejection (I21). | `servePageOps(link, deps)` | 2 | protocol, metrics, style-ledger, fixed-elements, chrome-visibility |
| **metrics** `src/page/metrics.ts` | Size, scroll, DPR, scrollbar width, RTL; scroll settling (10 frames, 3 stable); root scroll-style neutralization (D9). | `pageMetrics()`, `scrollToSettled(y, signal) → actualY`, `neutralizeScrollStyles(ledger)` | 2 | style-ledger, scope |
| **style-ledger** `src/page/style-ledger.ts` | Inline-style write log and semantic restore (I4). Single owner of every inline style Lasso writes on page elements. | `createStyleLedger(scope) → { set(el, prop, value, priority) }` | 2 | scope |
| **fixed-elements** `src/page/fixed-elements.ts` | DOM walk (open shadow roots), pin/hide/release choices; excludes the Lasso host by identity. | `createFreezer({ ledger, exclude }) → { pin() }` | 2 | geometry, style-ledger |
| **pick** `src/page/pick.ts` | Hit-testing heuristics and the multi-select set. | `resolvePickTarget(x, y, host)`, `createPickSet()` | 2 | coords |
| **chrome-visibility** `src/page/chrome-visibility.ts` | Frame choreography of capture hiding (when to hide, 2 frames, when to show) and HUD band measurement. | `hideForGrab(captureId)`, `showAfterGrab(captureId)`, `hudBand()` | 2 | host |
| **page-input** `src/page/input.ts` | Window-level listeners while the overlay is active and their retargeting rules (§8.1). | `bindPageInput(scope, host, handlers)` | 2 | scope, modifiers |
| **overlay-host** `src/ui/host/host.ts` (+ `style-adopter.ts`, `fonts.ts`, `placement.ts`) | Closed shadow root, host sheet, capture-hidden attribute, top-layer placement and modal-dialog adapter, CSP-safe style adoption per engine, Lasso font faces, Solid mount/dispose. | `mountOverlay(view, scope) → { host, setCaptureHidden(on), dispose }` | 2 | scope |
| **compositor** `src/image/compositor.ts` | Band surfaces, strip readback, PNG stream feeding, JPEG/WebP part canvases, compressed-cap enforcement, bitmap and surface release. | `createCompositor(plan, backend, scope) → { write(frame, span), full(), finish() → Encoded }` | 3 | output-plan, png-stream, pixels, encode |
| **encode** `src/image/encode.ts` | Single-surface encode: JPEG backdrop, quality constant, MIME verification and relabeling. | `encodeSurface(surface, plan) → Encoded`, `cropOne(blob, rect, dpr, plan)` | 3 | output-plan, pixels |
| **engines** `src/capture/engines/*` | The processing order of each strategy (Parnas rule 5). | `interface CaptureEngine { id; run(job, ctx) → Promise<Encoded> }` | 3 | tab-capture, protocol, compositor, encode, coverage, geometry |
| **engine-select** `src/capture/select.ts` | Which engines apply, in what fallback order, and the commit point after which fallback is illegal. | `enginesFor(job, caps) → CaptureEngine[]` | 3 | capabilities, failure, engines |
| **delivery** `src/capture/delivery.ts` | The whole delivery lifetime: lease, commit point, clipboard or download attempt, outcome, recovery save, release (I22). | `deliver(encoded, action, target) → DeliveryHandle { outcome, saveRecovered(), copyRecovered(target), release() }` | 3 | clipboard, downloads, scope |
| **coordinator** `src/capture/coordinator.ts` | `CaptureId` lifecycle, per-tab single flight, cancellation, tab and navigation watchers, progress fan-out. | `start(session, job) → CaptureId`, `cancel(id)`, `saveRecovered(id)` | 3 | select, engines, delivery, protocol, action-status |
| **overlay-model** `src/ui/state/overlay-model.ts` | Overlay phases and legal transitions; the Solid store is private. | Read accessors and commands (`hover`, `lock`, `addMember`, `resize`, `beginCapture`, `progress`, `finish`, `fail`, `dismiss`, `retry`) | 4 | coords, pick, modifiers, geometry |
| **components** `src/ui/components/*` | Visual recipes for each V2 component. | One Solid component per Doop component (§10.2) | 4 | none |
| **views** `src/ui/overlay/*`, `src/ui/popup/*` | Layout of each screen. | `OverlayApp`, `PopupApp` | 4 | overlay-model, components, copy |
| **copy** `src/ui/copy.ts` | All user-facing wording, including labels derived from the actual MIME. | `copy.*`, `causeLabel(failure)`, `savedLabel(mime, parts)` | 4 | failure |
| **entrypoints** `entrypoints/*` | Nothing; wiring only. | `defineBackground`, `defineUnlistedScript`, popup and offscreen pages | 5 | anything below |

### 5.1 Single ownership

| Concern | Sole owner | Everyone else may only |
|---|---|---|
| Source coverage (which rows, which grabs, scroll targets, stop rules) | `core/coverage` | Engines execute its requests and report observations. |
| Output limits and format policy (canvas limits, band/strip/part sizes, row cap, compressed cap, width cap, actual format) | `core/output-plan` | The compositor enforces the numbers it is handed and reports `full()`. |
| Delivery lifetime (lease, commit point, recovery, release) | `capture/delivery` | `clipboard` and `downloads` are stateless transports; the coordinator calls `deliver`. |
| Inline styles on page elements | `page/style-ledger` | `fixed-elements` and `metrics` write through it. |
| How the host is hidden | `ui/host` (attribute + sheet rule) | `chrome-visibility` decides when. |
| Session identity and wire format | `protocol` | Others use typed functions. |

Parnas checks applied:

1. **Data structure with its accessors:** selection/pick state only in `overlay-model`; the style restore log only in `style-ledger`; coverage state only in `coverage`.
2. **Control-block formats hidden:** no module outside `protocol` knows message names, envelopes, nonces, or frame layout.
3. **Processing order hidden:** "scroll → pin → (hide) → grab → write" exists only in `engines/stitch.ts`, driven by `coverage` requests; the coordinator only calls `engine.run`.
4. **Quirks hidden:** Firefox zoom/scale, default-format, and placeholder quirks only in `tab-capture`; Xray and CSP quirks only in `style-adopter`; offscreen only in `downloads` and `protocol/offscreen`; encoder MIME fallback only in `pixels` and `encode`.
5. **No order leaked by an interface:** `PickSet.union()` does not promise member order; `OutputPlan` does not promise band size to callers outside `image/`.

---

## 6. Uses hierarchy

Three rules, all enforced by `tests/arch/hierarchy.test.ts` (which parses imports with the TypeScript compiler API, already a dev dependency) and partly by Oxlint `no-restricted-imports`:

1. **No upward edges.** For every import `A → B`: `level(B) ≤ level(A)`.
2. **Same-level edges only from an allow-list.** The list is data in the test; any same-level edge not in it fails.
3. **Acyclic.** The module graph over `src/**` and `entrypoints/**` has no cycle (Tarjan SCC; any SCC with more than one module, or a self-import, fails).

Extra boundary rules: only `src/protocol/**` touches `runtime.connect`, `onConnect`, `sendMessage`, `onMessage`, `postMessage`, or `BroadcastChannel`; `browser.*` appears only in `src/platform/**`, `src/protocol/**`, `src/settings.ts`, and `entrypoints/**`; entrypoints never import each other; no `Portal` import under `src/ui/overlay/**`.

Allowed same-level edges:

| Level | Edges |
|---|---|
| 0 | `pacer → scope`, `pacer → steps`, `coverage → geometry`, `output-plan → geometry`, `png-stream → crc32` |
| 1 | `capabilities → pixels`, `tab-capture → capabilities`, `tab-capture → pixels`, `clipboard → protocol`, `clipboard → capabilities`, `downloads → protocol`, `downloads → capabilities`, `injector → capabilities` |
| 2 | `page-agent → metrics`, `page-agent → fixed-elements`, `page-agent → chrome-visibility`, `page-agent → style-ledger`, `metrics → style-ledger`, `fixed-elements → style-ledger`, `chrome-visibility → host`, `host → style-adopter`, `host → fonts`, `host → placement` |
| 3 | `coordinator → engines`, `coordinator → select`, `coordinator → delivery`, `select → engines`, `engines → compositor`, `engines → encode`, `compositor → encode` |
| 4 | `views → overlay-model`, `views → components`, `views → copy` |

```mermaid
graph BT
  core[L0 core: geometry coverage output-plan coords scope steps pacer modifiers failure]
  png[L0 png-stream crc32]
  proto[L1 protocol]
  plat[L1 platform: capabilities tab-capture pixels injector downloads clipboard action-status]
  settings[L1 settings]
  page[L2 page: agent metrics style-ledger fixed-elements pick chrome-visibility input]
  host[L2 ui/host: host style-adopter fonts placement]
  image[L3 image: compositor encode]
  capture[L3 capture: coordinator select engines delivery]
  ui[L4 ui: overlay-model components views copy]
  entry[L5 entrypoints]
  proto --> core
  plat --> core
  plat --> proto
  page --> core
  page --> proto
  page --> host
  host --> core
  image --> core
  image --> png
  image --> plat
  capture --> image
  capture --> core
  capture --> plat
  capture --> proto
  ui --> page
  ui --> host
  ui --> core
  ui --> settings
  entry --> capture
  entry --> ui
  entry --> plat
  entry --> settings
```

Pruning check ("cut off the upper levels"): Levels 0–1 form a usable capture library with no UI; Level 0 runs in plain Bun for tests and benchmarks.

---

## 7. Toolchain and project layout

### 7.1 WXT configuration

```ts
// wxt.config.ts (shape, not final code)
export default defineConfig({
  manifestVersion: 3,                                    // WXT defaults Firefox and Safari to MV2
  modules: ["@wxt-dev/module-solid"],
  solid: { vite: { solid: { delegateEvents: false } } }, // §8.1
  manifest: ({ browser }) => manifestFor(browser),       // §7.2, single source of truth
});
```

- **Exact pins, no ranges:** `wxt` 0.21.5, `@wxt-dev/module-solid` 1.1.4, `solid-js` 1.9.x (the exact patch is chosen in M1 and pinned without a caret, because `@wxt-dev/module-solid` does not pin the app's `solid-js`), `fflate`, `typescript`, `vitest`, `happy-dom`, `postcss` (bundle checker), `ultracite` 8.3.1. `bun.lock` committed.
- **Overlay entry:** `entrypoints/overlay.ts` uses `defineUnlistedScript`; no `matches`, so WXT adds nothing to `content_scripts`, `host_permissions`, or `web_accessible_resources`. The background injects it with `scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["/overlay.js"] })`.
- **Offscreen entry:** `entrypoints/offscreen/index.html`, Chrome build only (WXT `include` meta).
- **Popup entry:** `entrypoints/popup/index.html` + `main.tsx` (from M4).
- **Storage:** `import { storage } from "wxt/utils/storage"`.
- **TypeScript:** `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`.

### 7.2 Manifests (generated, snapshot-tested)

| Key | Chrome / Edge | Firefox | Safari |
|---|---|---|---|
| `manifest_version` | 3 | 3 (`--mv3`) | 3 (`--mv3`) |
| `permissions` | `activeTab`, `scripting`, `downloads`, `clipboardWrite`, `storage`, `offscreen` | `activeTab`, `scripting`, `downloads`, `clipboardWrite`, `storage` | `activeTab`, `scripting`, `clipboardWrite`, `storage` |
| `debugger`, `optional_permissions`, `host_permissions`, `content_scripts`, `web_accessible_resources`, `alarms` | absent | absent | absent |
| `background` | `service_worker` | `scripts` (event page) | as WXT emits for Safari MV3 (snapshot recorded in M1) |
| `commands.open-preview.suggested_key` | `Ctrl+Shift+S` / mac `Command+Shift+S` | `Alt+Shift+S` / mac `Alt+Shift+S` | `Ctrl+Shift+S` / mac `Command+Shift+S` |
| `action.default_popup` | `popup.html` (from M4) | same | same |
| Version floor | `minimum_chrome_version: "120"` | `browser_specific_settings.gecko`: `id`, `strict_min_version: "128.0"`, `data_collection_permissions: { required: ["none"] }` | n/a |

`tests/manifest.test.ts` builds each target (`wxt build -b chrome`, `wxt build -b firefox --mv3`, `wxt build -b safari --mv3`) and asserts `manifest_version: 3`, the exact permission sets, the per-browser command keys, and the absence of every forbidden key, `debugger` and `optional_permissions` included. The `action.default_popup` assertion is added in M4 together with the popup; M1 has no popup and no `action.onClicked` handler (the shortcut is the M1 entry point), so there is no temporary code.

### 7.3 Tree

```text
lasso/
├── package.json · bun.lock · wxt.config.ts · tsconfig.json · vitest.config.ts
├── oxlint/oxfmt config · AGENTS.md                      (written by ultracite init)
├── entrypoints/
│   ├── background.ts            commands/onConnect/tabs/downloads wiring → coordinator
│   ├── overlay.ts               defineUnlistedScript → overlay-host + page-agent
│   ├── popup/{index.html,main.tsx}                       (M4)
│   └── offscreen/{index.html,main.ts}                    (Chrome only)
├── src/
│   ├── core/{geometry,coverage,output-plan,coords,scope,steps,pacer,modifiers,failure}.ts
│   ├── protocol/{envelope,ops,channel,bytes,offscreen}.ts
│   ├── platform/{capabilities,tab-capture,pixels,injector,downloads,clipboard,action-status}.ts
│   ├── settings.ts
│   ├── page/{agent,metrics,style-ledger,fixed-elements,pick,chrome-visibility,input}.ts
│   ├── image/{compositor,encode}.ts · image/png/{png-stream,crc32}.ts
│   ├── capture/{coordinator,select,delivery}.ts · capture/engines/{visible,stitch,firefox-rect}.ts
│   └── ui/
│       ├── host/{host,style-adopter,fonts,placement}.ts (+ trusted-html.ts only if P0-10 needs it)
│       ├── styles/{host,tokens,motion,base}.css
│       ├── components/{Capsule,Button,Chip,Divider,Segmented,PixelLoader,Badge,LoadingState,CaptureHud,Selection,HintBar,Notice,Logo,PopRow,SettingRow,Kbd,Icon}.tsx
│       ├── state/overlay-model.ts
│       ├── overlay/{OverlayApp,QuickPreview,Picker,Freestyle,LockedToolbar,SizeChip}.tsx
│       ├── popup/PopupApp.tsx
│       └── copy.ts
├── assets/fonts/{geist-latin.woff2,geist-mono-latin.woff2}   (subset, variable)
├── public/icon/{16,32,48,128}.png
├── tests/{core,image,protocol,platform,page,capture,ui,arch}/… · tests/pages/*.html (fixtures)
└── scripts/{check-bundle,check-tests,subset-fonts,bench-png,bench-png-browser,serve-fixtures,verify-capture}.ts
```

### 7.4 Lint, format, test

Setup (M1), outputs pasted into the PR:

1. `bunx ultracite@8.3.1 --version` (reports 8.3.1) and `bunx ultracite@8.3.1 init --help`.
2. `bunx ultracite@8.3.1 init --yes --pm bun --linter oxlint --frameworks solid vitest --agents droid --install-skill` (no `--type-aware`, no `--js-plugins`).
3. Confirm `package.json` pins `"ultracite": "8.3.1"` exactly (fix the pin if `init` wrote a range). From then on `bunx ultracite check|fix|doctor` resolves the pinned local copy.
4. `bunx ultracite fix`, then `bunx ultracite check` (exit 0), then `bunx ultracite doctor` (no findings).

**Rule policy: zero disables.** No rule is set to `off` beyond what Ultracite generates, and there are no inline disable comments of any kind. `tests/arch/no-disables.test.ts` scans `src/`, `entrypoints/`, `scripts/`, and `tests/` for `oxlint-disable`, `eslint-disable`, `biome-ignore`, `@ts-ignore`, `@ts-expect-error`, and `@ts-nocheck`, and diffs the lint config against the M1 snapshot of what `init` generated. The only permitted config edits are the project `no-restricted-imports` rules (§6) and the temporary legacy `ignorePatterns` below.

How the code satisfies the rules that most often push projects toward disables:

| Rule (Ultracite 8.3.1 Oxlint core) | Approach | Proven in |
|---|---|---|
| `no-await-in-loop` | Sequential async work (stitch grabs, pacer queue, byte frames, PNG strips with yields, offscreen handoff) is written as step functions run by `steps.iterate(state, step, signal)`: `const run = (s) => step(s, signal).then((r) => (r.done ? r.value : run(r.next)))`. Fixed lists use `steps.sequence`, a `reduce` over `.then`. The stack stays flat; pending promises are O(steps), at most a few thousand per run, measured in `bench:png`. | M1 (`steps.ts`, `pacer.ts`, `coordinator.ts`) |
| `no-bitwise` | CRC-32 uses byte lanes: an `XOR8` table (`Uint8Array(65536)`, built once with arithmetic bit tests) and the standard 256-entry CRC table split into four byte lanes. Per input byte: `i = XOR8[c0 * 256 + byte]`, then `c0' = XOR8[T0[i] * 256 + c1]`, `c1' = XOR8[T1[i] * 256 + c2]`, `c2' = XOR8[T2[i] * 256 + c3]`, `c3' = T3[i]`; the final complement is `255 - lane`. Big-endian lengths and CRCs are written with `DataView.setUint32`. PNG filters rely on `Uint8Array` wraparound (`out[i] = x - left`) and `Math.abs` for Paeth. Adler-32 and deflate live in `fflate`, which is not linted. | M2 (`crc32.ts`, `png-stream.ts`), with known vectors and a throughput number in `bench:png` |
| Ultracite `solid` preset | Covers JSX accessibility rules only, not Solid reactivity. Reactivity mistakes (destructured props, reads outside tracking scopes) are caught by component tests and a fixed item in the adversarial review checklist (§11.1). | M4 |

**Legacy files during M1–M4:** the Ultracite config's `ignorePatterns` (linter and formatter) list exactly the dormant legacy files: `background.js`, `capture-pipeline.js`, `content.js`, `content.css`, `fixed-elements.js`, `geometry.js`, `hotkey.js`, `messages.js`, `popup.html`, `popup.css`, `popup.js`, `selection-ui.js`, `manifest.json`, `test/**`. Legacy stays byte-for-byte untouched until M5, which deletes the files and these ignores in the same commit; afterwards `ignorePatterns` holds only generated directories (`.output/`, `.wxt/`).

`package.json` scripts: `dev`, `dev:firefox` (`wxt -b firefox --mv3`), `build` (`wxt build -b chrome`), `build:firefox` (`wxt build -b firefox --mv3`), `build:safari` (`wxt build -b safari --mv3`; the Xcode converter step runs on macOS only), `typecheck` (`wxt prepare && tsc --noEmit`), `test` (`vitest run --reporter=default --reporter=json --outputFile=.vitest/report.json`), `lint` (`ultracite check`), `fix`, `check:bundle`, `check:tests`, `bench:png`, `bench:png:browser`, `serve:fixtures`, `verify:capture`, `verify` (= typecheck + lint + test + check:tests + all three builds + check:bundle).

---

## 8. Hard edge cases, solved

### 8.1 Overlay injection, session binding, host, and input

**Injection.** Background `ensureOverlay(tabId)`:

1. If the tab has a live session (connected port bound to the tab's current document nonce), skip injection.
2. Else `executeScript({ files: ["/overlay.js"], target: { tabId, frameIds: [0] } })`.
3. The script's `main` reads `globalThis.__lassoOverlay` (the isolated world is shared across injections into the same document):
   - absent → boot: generate `documentNonce = crypto.randomUUID()`, mount the host, connect → returns `{ state: "booted", nonce }`;
   - present with a connected link → `{ state: "present", nonce }`;
   - present with a **disconnected** link (the SW restarted since boot) → open a new port with the same nonce → `{ state: "reconnected", nonce }`. It never returns `"present"` for a dead port.
4. The overlay connects `lasso/session@1` and sends `hello { nonce, protocol }`. The background binds the session to `(sender.tab.id, sender.frameId === 0, port, nonce)`. It does not use `sender.documentId` (Firefox 153+ only). A hello from the same tab with a different nonce means a new document: the older session closes. A hello whose nonce does not match the value `executeScript` just returned is rejected.

**Idle disconnects are normal.** Chrome stops an idle SW after 30 s, so a user who keeps the picker open longer loses the port. Outside `running`, the overlay keeps its state and `BackgroundLink` reconnects lazily on the next action (`hello` with the same nonce). Only a disconnect during `running` is an interruption (§8.8). An orphaned overlay (extension reloaded, `browser.runtime?.id` missing) restores the page and unmounts.

**Host element.** `<lasso-overlay>`, with **no inline style**. The closed shadow root is attached and its sheet adopted before the host is inserted, so no unstyled frame exists. The host is shown with `popover="manual"` and `showPopover()` (top layer), with placement adjusted for modal dialogs (§8.12). If popovers are unavailable or `showPopover` throws, the same sheet's `position: fixed` and `z-index: 2147483647` apply.

**Host sheet** (`src/ui/styles/host.css`, first in the adopted sheet; order matters):

```css
:host {
  all: initial !important;
  display: block !important;
  position: fixed !important;
  inset: 0 !important;
  width: auto !important;
  height: auto !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  overflow: visible !important;
  z-index: 2147483647 !important;
  pointer-events: none !important;   /* controls opt back in with pointer-events: auto */
  color-scheme: dark !important;
}
:host([data-lasso-hidden]) {
  visibility: hidden !important;
}
```

Why this is correct: inner-context `!important` declarations beat outer-context `!important` declarations (CSS Cascade, cascade contexts), so no page rule can restyle the host. The same fact is why capture hiding cannot be an inline `visibility: hidden !important` on the host: that is an outer-context declaration, and `:host { all: initial !important }` resets `visibility` with inner-context importance. The hiding rule therefore lives in the same shadow sheet, after `:host`, with higher specificity (`:host([attr])`). No component may declare `visibility: visible`, which would escape the inherited `hidden`; `check:bundle` fails on it.

**Style adoption** (`style-adopter`, branch chosen by probe on a throwaway shadow root at boot, never by version number):

| Engine | Method | Why |
|---|---|---|
| Chromium, Safari, Firefox ≥ 153 | `const s = new CSSStyleSheet(); s.replaceSync(css); shadow.adoptedStyleSheets.push(s)` | Constructable sheets are not subject to `style-src`. Firefox 153 allows the push through Xrays (bug 1751346). |
| Firefox 128–152 | `shadow.adoptedStyleSheets.wrappedJSObject.push(s)` | Bug 1827104 comment 7: pushing a content-script value through the Xray throws "Accessing from Xray wrapper is not supported"; the unwrapped array accepts it. The page cannot reach the closed root, so exposing the array to the page compartment leaks nothing usable. |
| Fallback | `<style>` inside the shadow root | Page CSP may block it on Firefox (bug 1267027). |

After adoption, a sentinel element inside the root is checked with `getComputedStyle`. If no branch applied styles, the overlay reports `styles-blocked`, unmounts, and the injector treats the page as restricted (popup direct capture, §8.9). Lasso never renders unstyled. The 128 ESR branch is unit-tested with a fake Xray-shaped shadow root and verified live on Firefox 128 ESR (External, P0-7).

**Events inside a closed root.** Solid 1.x attaches delegated listeners to `document`, and `composedPath()` seen from `document` excludes nodes inside a closed tree. Decision:

- Compile with `delegateEvents: false`, so every JSX handler becomes `addEventListener` on its own element inside the shadow root; Solid installs nothing on `document` or `window`.
- No `<Portal>` in overlay code (`no-restricted-imports`).
- `check:bundle` fails if `.output/*/overlay.js` contains `delegateEvents(` or a `$$click`-style delegated property.

**Page-input retargeting rules** (`page/input.ts`, window listeners with `{ capture: true }`, all removed by scope). Events that originate inside our closed root reach window listeners retargeted so that `event.target === host`.

| Event | Rule |
|---|---|
| `keydown`: Escape, `C`, `S`, Ctrl/Cmd+C, Ctrl/Cmd+S | Handled **regardless of `event.target`**, including `target === host`. Focus is often inside the closed root (on `Save PNG`, `Try again`, or a toolbar button) and the shortcuts must still work. The handler decides by overlay phase, ignores `isComposing`, then calls `preventDefault()` and `stopImmediatePropagation()` so the page, including a page `<dialog>`'s cancel handling, never sees the key. |
| `keydown`: arrows, Tab, Enter, Space | Never handled here. They belong to the focused component inside the root (segmented roving focus, buttons). |
| `pointermove` (hover-pick), `pointerdown` (start draw or pick) | Ignored when `target === host` (the pointer is over Lasso UI). Page targets drive pick and draw; page handlers are suppressed. |
| Resize handles, toolbar, segmented control | Handled by their own element listeners inside the root; handles call `setPointerCapture` on themselves, so their move/up events are retargeted to the host at window level and ignored by page-input. |
| `wheel`, `touchmove` (freeze), `selectstart` | Page targets only, during locked and running phases. |

`input.test.ts` dispatches a keydown whose target is the host (focus inside a closed root in happy-dom) and asserts the Esc/C/S intents fire; a pointermove on the host is ignored. P0-18 confirms the retargeting on a real build (Local).

**Mount and teardown.** `mountOverlay` calls Solid `render()` into a div inside the shadow root and registers on the overlay scope: Solid `dispose`, `hidePopover` + host removal, the Lasso font faces (§8.10), every page-input listener, timers, and focus restoration (§8.12). The overlay scope closes on Esc/close, done exit, error dismiss, orphaned runtime, and `pagehide`. It does **not** close on a session disconnect (§8.8).

### 8.2 Capture hiding (shutter), HUD placement, and proof of clean pixels

**Primitive, split by ownership:**

- `host.setCaptureHidden(on)` toggles `data-lasso-hidden` (rule above).
- `chrome-visibility.hideForGrab(captureId)` sets it, awaits 2 `requestAnimationFrame`s (I7), and replies `hidden`. `showAfterGrab(captureId)` clears it when the background reports `captured` (pixels in hand, before decode). Ops with a stale `CaptureId` are ignored (I21). `PageCaptureScope` registers `setCaptureHidden(false)` as a disposer, so every exit unhides (I13).

**The fixed-element walker never touches our host.** `createFreezer({ ledger, exclude: host })` skips the host by identity (`node === exclude`) before reading its style. Without this, the walker would see a `position: fixed` element covering the viewport, classify it as a scrim (`treatmentFor` → hide), and write inline styles onto our own host. `fixed-elements.test.ts` asserts the host is never written to and never appears in the style ledger.

**HUD placement.** Doop frames 07a (running) and 07b (done) dock the capture HUD bottom-center at **`bottom: 24px`**; `top: 76px` is the quick preview only (D13). Every capture uses the bottom HUD. At the shutter moment the quick preview or selection toolbar is hidden with the rest of the host; after `showAfterGrab` the overlay renders only the HUD (the `running` phase draws no selection, scrim, or toolbar). Running → done/error is a width morph inside the HUD.

**Single-frame captures (visible area, picked element, freestyle):**

| Frame | Page | Background |
|---|---|---|
| t0 (click) | Arm clipboard if click-armed (§8.6). Model → `running`. `hideForGrab()`. | |
| t0 + 2 frames | reply `hidden` | `captureViewport(tabId, windowId, signal)` |
| + capture latency | | send `captured` |
| next frame | `showAfterGrab()`; HUD appears at `bottom: 24px` ("Copying…" / "Saving…") | crop, encode, deliver; progress events |

**Stitch** keeps the HUD visible after the first grab and masks it out of the output (§8.3). **Firefox one-pass renders** draw the DOM wherever the host sits, so the host stays hidden for the whole render loop; chunk progress goes to the toolbar badge (`action-status.progress`, e.g. `3/7`); the HUD returns at `Encoding…` (V3).

**Proof of zero overlay pixels (I17).**

- Structural: `host-sheet.test.ts` parses `host.css` with PostCSS and asserts `:host([data-lasso-hidden]) { visibility: hidden !important }` follows the `:host` block; `check:bundle` asserts the built overlay CSS still has that order and contains no `visibility: visible`.
- Unit: `chrome-visibility.test.ts` asserts the background grab is requested only after the `hidden` ack, and that the attribute is set before the 2-frame wait.
- Real pixels: fixture `tests/pages/shutter.html` attacks the host from page CSS (`lasso-overlay { visibility: visible !important; display: block !important; opacity: 1 !important }`, `* { visibility: visible !important }`) and paints a 64 px checkerboard of two colors that no Lasso token uses (`#f5d742`, `#3fa7d6`). Block edges land on whole device pixels at DPR 1, 1.25, 1.5, 1.75, and 2. `scripts/verify-capture.ts --palette shutter` asserts every pixel of the saved PNG is within a small tolerance of one of the two colors. It runs for visible, element, freestyle, and full-page (stitch with visible HUD) captures (P0-17 and M1/M3, Local; Firefox External).

### 8.3 Stitch with a visible HUD: exact coverage

Notation (integers are device rows):

- `dpr` from `pageMetrics`; `V` = viewport height (CSS px); `Vd` = height of the decoded frame (authoritative; must be within 1 row of `V × dpr`, otherwise the run fails with `zoom-changed`).
- `Bd` = HUD band: `ceil((V − hudTopCss + shadowTopCss) × dpr)`, where `hudTopCss` is the HUD's `getBoundingClientRect().top` and `shadowTopCss` is the upward extent of the `--v2-lift` shadow. Measured by `chrome-visibility.hudBand()` when the HUD mounts and re-measured on every grab ack; the planner keeps the maximum seen. With `bottom: 24px`, a 36 px capsule, and the lift shadow, `Bd ≈ 76 × dpr`, about 10% of an 800 px viewport.
- `w` = `lastWrittenDeviceRow`, the exclusive end of rows already written (starts at the crop top, or 0).
- `end` = `min(pageBottomDev, cropBottomDev, maxDeviceRows)`; `pageBottomDev` is re-measured after every grab and only grows (I12).
- `u` = `wholePixelUnit(dpr)`; `maxScroll` = page height − `V` (CSS).

Run mode: `hud-visible`, unless `Bd ≥ 0.25 × Vd` (tiny viewport), in which case every grab is hidden. The first anomaly also switches the rest of the run to hidden grabs.

Each step (`nextGrab` / `recordGrab`, pure):

1. **Target.** `t = clamp(floor((w / dpr) / u) × u, 0, maxScroll)`: on the whole-pixel grid and never past `w`, so rounding cannot open a gap.
2. **Grab mode.** With the expected `frameTop = t × dpr`, a grab is **hidden** if it is grab 0 (the shutter moment), if the run is in hidden mode, or if this frame can reach the end but the end lies inside the HUD band: `frameTop + Vd − Bd < end ≤ frameTop + Vd`. A mid-page grab (`end > frameTop + Vd`) is HUD-visible, because the next grab will show its band rows near the top of the viewport. The last grab of a run, clamped at `maxScroll`, always meets the hidden condition (`end = frameTop + Vd`), so **the final bottom rows are captured once by a hidden grab** with zero HUD pixels. A grab whose end lies above the band (`end ≤ frameTop + Vd − Bd`, e.g. a crop bottom) completes the run HUD-visible.
3. **Execute (engine).** Scroll to `t` and settle (10 frames, 3 stable); pin fixed elements (I5); if hidden, `hideForGrab`; grab; `showAfterGrab`. The page reports the actual settled `scrollY` (`a`) and the page height.
4. **Record.** `top = sliceGeometry(a, V, pageHeight, dpr).destY` (= `round(a × dpr)`). `cleanEnd = min(end, hidden ? top + Vd : top + Vd − Bd)`.
   - **Normal** (`top ≤ w < cleanEnd`): write rows `[w, cleanEnd)` taken from frame rows `[w − top, cleanEnd − top)`; set `w = cleanEnd`. Rows are tracked from the actual settled `scrollY`, never from assumed uniform steps, and no row is written twice.
   - **Gap** (`top > w`, e.g. a snap or a page script moved past the target): rows `[w, top)` are not in this frame. Discard the frame. If the previous settled offset `p` shows those rows (`round(p × dpr) + Vd > w`), the next request is a **repair grab**: scroll back to `p`, hidden, writing `[w, min(end, round(p × dpr) + Vd))`. Otherwise the rows cannot be reached and the run stops (step 5). Either way the run switches to hidden mode.
   - **Stall** (`cleanEnd ≤ w`: the page did not move, or moved backward): if this grab was HUD-visible, retry once hidden at the same offset (the rows under the band become available). If a hidden grab makes no progress, stop.
   - Any anomaly switches the rest of the run to hidden mode, because a page that snaps or re-scrolls once usually does it again.
5. **Stop** when `w ≥ end` (complete), after 500 grabs including repairs (I12), when the compositor reports `full()` (compressed cap, §8.5), or on a stall or gap that a hidden grab cannot resolve. If `w < min(pageBottomDev, cropBottomDev)`, the result carries `truncated` with the covered height and a `Notice` explains the reason (I15).

D9 removes most anomalies at the source: during a full-page run the root has `scroll-snap-type: none`, `scroll-behavior: auto`, and `overflow-anchor: none`, restored through the style ledger. The anomaly rules handle what remains (page scripts that re-scroll, content shifting above the viewport).

Fractional DPR: targets sit on the whole-pixel grid, so `a × dpr` is an integer whenever the browser honors the target. When it does not, `top` is rounded as in legacy `sliceGeometry`, and the worst case is a one-device-row shift at that boundary; the DPR fixtures in M3 check it visually.

Worked example, `H = 2400`, `V = 800`, `Bd = 52`, DPR 1: grab 0 hidden at 0 → `[0, 800)`; grab 1 visible at 800 → `[800, 1548)`; grab 2 visible at 1548 → `[1548, 2296)`; grab 3 target 2296 clamps to 1600 → hidden → `[2296, 2400)`. That is 4 grabs, against 3 for legacy.

`coverage.test.ts` runs a scripted page model (it can snap, stall, re-scroll, grow, and paint a marked HUD band) and asserts the exact write spans and grab modes:

| Case | Expected |
|---|---|
| Single viewport (`H ≤ V`) | 1 hidden grab, `[0, Hd)` |
| Viewport + 1 row (`H = V + 1`) | grab 0 hidden `[0, Vd)`; grab 1 clamped to `maxScroll = 1`, hidden, `[Vd, Hd)` |
| `H = 1600`, `V = 800`, `B = 52` | grab 0 hidden `[0, 800)`; target 800 = `maxScroll` → hidden `[800, 1600)`; 2 grabs, none HUD-visible |
| `H = 10,000` | Every row written once; no row from a HUD-visible grab lies in its band; grab count matches the closed form |
| Scroll-snap jump | Gap detected → repair grab at the previous offset (hidden) → hidden mode → full coverage |
| Stall at 3,000 of 5,000 | Hidden retry, then stop: `truncated`, covered height reported |
| Lazy growth 5,000 → 9,000 | Covers 9,000 |
| Resized crop | Grabs only the rows of the crop |
| Grab cap, row cap, compressed `full()` | Stops with `truncated` |
| DPR 1, 1.25, 1.5, 1.75, 2 | Each case above at each DPR |
| Property test (seeded) | Random `H`, `V`, `B`, DPR, and snap/stall scripts: rows `[start, end)` written exactly once and in order, no HUD-band rows from visible grabs, termination within 500 grabs (I17, I18) |

### 8.4 Coverage planning vs output limits

The legacy bug: `screenshotChunks(40000, 1, 8192, 3840)` caps the *source* plan at the single-canvas limit: `min(32767, floor(268435456 / 3840))` = 32,767, so chunks end at exclusive row 32,767 and the PNG encoder never sees the rest. Legacy stitch stops the same way when its one canvas fills. An output limit was deciding how much of the page to capture.

v2 separates three units, each with one owner:

| Unit | Decided by | Bounded by | Never bounded by |
|---|---|---|---|
| Grab / chunk (one source image) | `coverage` | Viewport (stitch); `maxChunkDevicePx = min(P0-4 measured rect limit, bandRows)` (Firefox `rect`) | Output canvas limits |
| Band / part (output working unit) | `output-plan` | `BAND_BYTES` (PNG), canvas dim/area and `PART_BYTES` (JPEG/WebP) | Page height |
| Coverage (total rows captured) | `coverage`, with numbers from `output-plan` | 500 grabs or chunks; `MAX_OUTPUT_DEVICE_ROWS = 131,072` (4× the legacy cap, enough for 40,000 CSS px at DPR 3); `MAX_PNG_COMPRESSED_BYTES = 256 MiB` (enforced at runtime through `full()`); page end; crop bottom | Canvas dimension 32,767 and area 268,435,456 |

`coverage.planRectChunks({ pageHeightCss, dpr, maxChunkDevicePx, maxDeviceRows, cropCss })` computes the covered CSS height `min(pageHeight, cropBottom, floor(maxDeviceRows / dpr / u) × u)` and then calls `screenshotChunks(coveredCss, dpr, maxChunkDevicePx)` with three arguments (§4.4).

**Firefox `rect` specifics** (`engines/firefox-rect.ts` + `tab-capture`):

- The renderer cannot reset scroll for us (`resetScrollPosition` is honored only for privileged Mozilla add-ons), so fixed and sticky elements render at the page's current scroll state. The engine scrolls to 0, applies the freezer (pin/hide/release, I3) once, and restores afterwards.
- Every chunk result is decoded and its size checked against `chunk × dpr × zoom` (±1 px). A 1×1 image (Firefox returns `BLACK_1PX_PNG` for system-principal or other-extension documents with `rect`) or any size mismatch means `EngineDeclined` before the first committed chunk (the selector falls back to stitch) and a failure after it.
- P0-4 (External) verifies on Firefox 128 ESR and release with the marked fixture: correct off-viewport rows at non-zero X and Y scroll, zoom 100/110/150%, DPR 1/2, sticky and fixed elements at scroll ≠ 0, a `100vh` hero that does not stretch, restricted pages detected through placeholder output, and the maximum reliable chunk height.

**Acceptance tests (40,000 px):**

- `coverage.test.ts`: `planRectChunks` for 40,000 CSS px at DPR 1 and width 3,840 ends at 40,000 (not 32,767); DPR 2 ends at 80,000 device rows; DPR 3 at 120,000.
- `tests/capture/fullpage-40k.test.ts`: a synthetic 40,000 CSS px document where row `r` has the marker `R = r mod 256`, `G = floor(r / 256) mod 256`, `B = 0x5A`. A fake tab-capture returns frames with the HUD band painted magenta on HUD-visible grabs. The real stitch engine, `coverage`, compositor, and `png-stream` run on the pure pixel backend (narrow 64 CSS px width; width does not affect coverage). The test decodes the PNG (fflate `unzlibSync` + unfilter) and asserts `IHDR.width = 64 × dpr`, `IHDR.height = 40,000 × dpr`, every device row's marker equals the expected CSS row, **the last row's marker is 39,999**, and no magenta pixel exists. Runs at DPR 1 and 2.
- Real browser (Local, manual): `tests/pages/tall-40k.html` paints the same markers in an 8 px left column (2,000 px `<canvas>` tiles). After a manual capture, `bun run verify:capture screenshot.png --expect tall-40k --dpr <n>` checks dimensions, monotone markers without repeats or gaps (±1 row at fractional DPR), last marker 39,999, and the shutter palette elsewhere. Run in Chromium 158 at DPR 1 and 2 (`--force-device-scale-factor=2`) and at 1.25, 1.5, 1.75.

### 8.5 Output: PNG streaming, memory, width, MIME, and parts

`planOutput` is pure and table-tested. It never needs the final height.

| Source / format | Plan |
|---|---|
| Single frame (visible, element, freestyle), save in any format or copy as PNG (I1) | One surface, native `convertToBlob` with MIME verification. |
| Full page, PNG save, and full-page copy (I1) | **PNG stream** through band surfaces. |
| Full page, JPEG or WebP | **Parts**, each one canvas. |

**PNG stream (`png-stream.ts`).** Height is not an input:

```ts
createPngStream({ width, level }) → {
  writeRows(rgba: Uint8ClampedArray, rows: number): void, // filter + deflate; IDAT chunks emitted as fflate produces output
  rowsWritten(): number,
  compressedBytes(): number,
  finish(): Blob, // flush deflate, then new Blob([PNG_SIG, IHDR(width, rowsWritten()), ...idatChunks, IEND], { type: "image/png" })
}
```

- Filtered and deflated scanlines do not depend on the image height, so IDAT chunks are written as bands arrive and the IHDR is built in `finish()` once the final height is known. Nothing is re-encoded, and the height is exact for lazy-growing pages, cropped stitches, and early stops (I19).
- Color type 2 (RGB, 8 bit): tab captures are opaque, so alpha is dropped during filtering (25% less data to deflate).
- Row filter: adaptive per row (None/Sub/Up/Average/Paeth, minimum sum of absolute differences, the libpng heuristic), unless `bench:png` shows Up-only within 5% of the size at ≥1.5× the speed; the bench decides and the choice is recorded.
- Each fflate `ondata` chunk becomes one IDAT chunk (`DataView.setUint32` length, `IDAT`, data, CRC) and is wrapped in a `Blob` right away, so retained bytes can live in the browser's blob storage instead of the JS heap.
- **RAM is O(compressed output), not O(1).** Retained IDAT parts grow with the compressed size; the working set is O(band). The hard cap is `MAX_PNG_COMPRESSED_BYTES = 256 MiB`: before starting a band whose worst-case deflate output (≈ its raw RGB size) could cross the cap, the compositor reports `full()`, coverage stops, and the result is `truncated` with a notice.

**Band memory (`output-plan`):**

- `BAND_BYTES = 32 MiB` of RGBA. `bandRows = max(1, floor(BAND_BYTES / (widthDev × 4)))`. A 3,840 px wide band is `floor(33,554,432 / 15,360)` = **2,184 rows (32.0 MiB)**; 2,560 px → 3,276 rows; 1,280 px → 6,553 rows. Never 8,192 rows (120 MiB at 3,840 px).
- Readback in strips of ≤ 4 MiB (`stripRows = max(1, floor(4 MiB / (widthDev × 4)))`, 273 rows at 3,840 px) with `getImageData` on a surface created with `{ willReadFrequently: true }` (CPU-backed, no GPU readback stall). Each strip is filtered, deflated, and dropped. There is never a whole-band `getImageData` copy.
- Frames larger than a band (Firefox chunks, very tall viewports) are drawn into the band in pieces of ≤ `bandRows`; Firefox chunk height is capped at `bandRows` (§8.4).
- Peak working set ≈ band 32 MiB + one strip ≤ 4 MiB + one decoded frame (≤ viewport, e.g. 33 MiB at 3,840 × 2,160) + deflate state (< 1 MiB), plus the retained compressed output (≤ 256 MiB).

**Width policy.** Output width is the layout viewport width in device px (D10) or a crop of it, so it is bounded by the screen. `widthCap = min(limits.maxCanvasDim, floor(BAND_BYTES / 4))`, in practice `maxCanvasDim` (32,767 on Chromium and Firefox; Safari uses the P0-15 value, with a conservative default of 16,384 until measured). If the width exceeds the cap, the output is cropped to the cap from the inline-start edge (left for LTR, right for RTL) and a `Notice` says "Cropped to 16,384 px wide". Row splitting cannot fix width, and horizontal tiling is a non-goal (§15) because no real viewport reaches the cap. WebP wider than 16,383 px falls back to PNG ("Saved PNG · too wide for WebP").

**MIME verification (I20).**

- `capabilities.encoders` probes once per background lifetime with a 1×1 `convertToBlob` for `image/jpeg` and `image/webp` and records the returned `blob.type`.
- `planOutput` picks the actual format up front: requested WebP that encodes as PNG becomes a PNG plan with the label "Saved PNG · WebP not supported here".
- `pixels.encode` still checks every blob. A type that differs from the plan is relabeled from `blob.type` (extension, done label, and later parts follow the first part's actual type). If a later part differs from the first, the run fails with `encode-mismatch` rather than mixing types.
- Extension map: `image/png → png`, `image/jpeg → jpg`, `image/webp → webp`; labels come from `copy.savedLabel(actualMime, parts)`.

**JPEG/WebP parts.**

- `partRows = min(limits.maxCanvasDim, floor(limits.maxCanvasArea / widthDev), floor(PART_BYTES / (widthDev × 4)), format limit)` with `PART_BYTES = 128 MiB` and format limit 16,383 (WebP) or 65,535 (JPEG).
- The first part canvas is preallocated with `min(partRows, stitchCanvasFor(measuredHeightCss, V, dpr, widthCss))` (legacy growth allowance); later parts use `partRows`. The last part is trimmed by encoding a cropped copy (peak about 2 × `PART_BYTES` for a moment).
- Part *k* is encoded and released when part *k + 1* starts; JPEG parts paint the white backdrop (I2). Files are `screenshot-1of3.jpg` and so on; the done label reads "Saved 3 JPEG parts".

**Copy of an oversize image.** Every copy is lossless PNG (I1): single frames encode natively, full pages stream. If the clipboard write rejects (OS or browser limits recorded in P0-12), the error HUD shows `Too large` with `Save PNG`.

**`bench:png`** (Bun, `scripts/bench-png.ts`) and **`bench:png:browser`** (bundles the same module and inputs into `tests/pages/bench/`; opened manually in Chromium 158, it runs the encoder in a Worker with real `OffscreenCanvas` strip readback):

- Inputs are not uniform rows: (1) high-entropy synthetic screenshots (seeded noise regions, photo-like gradients, and glyph-like runs mixed per band); (2) fully random RGB, the incompressible bound used to size cap headroom; (3) three committed real captures (news page, docs page, image gallery, about 1,280 × 8,000 each) decoded and tiled to 40,000 rows.
- Sizes: 1,280 × 40,000; 2,560 × 80,000; 3,840 × 20,000.
- Reported: wall time, raw MB/s, compressed size against the 256 MiB cap, CRC share of time, peak RSS (Bun) or `performance.measureUserAgentSpecificMemory()` (browser; the fixture server sends COOP/COEP for this page), and maximum pending-promise depth from `steps.iterate`.
- Gates: working set (RSS minus retained compressed bytes) differs by ≤ 10% between 20,000 and 80,000 rows; the M5 gate for a 1,280 × 40,000 real-screenshot encode in Chromium 158 on this machine is ≤ 3 s. Firefox browser bench is External.

### 8.6 Focus-safe clipboard

Strategy (`capabilities.clipboard`, computed once per background lifetime and sent in the session hello):

| Context | Strategy | Detection |
|---|---|---|
| Chrome 157+ service worker | `sw-navigator`: `navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])` | `typeof navigator.clipboard?.write === "function" && typeof ClipboardItem === "function"` in the SW |
| Firefox background event page | `firefox-image-data`: `browser.clipboard.setImageData(await blob.arrayBuffer(), "png")` | `typeof browser.clipboard?.setImageData === "function"` |
| Chromium < 157 and forks without SW clipboard | `page-promise` | detection above fails |
| Safari | `page-promise` | browser id (`clipboardWrite` does not reach content scripts) |

**Background strategies:** the PNG never leaves the background; no page focus is involved. `delivery` reports `Written` or `Blocked`.

**`page-promise` path:**

1. In the Copy click or `C` / Ctrl+C keydown handler, synchronously and before any `await`: `armClipboard(captureId, link)`.
   - If `!window.isSecureContext` or `navigator.clipboard?.write` is missing (for example an `http://` page), it returns `Unavailable` at once (D18). The capture runs with `delivery: "recover"`: after encoding, the background retains the PNG and the HUD goes straight to the error state `Clipboard blocked` with `Save PNG` focused. No clipboard attempt is made.
   - Otherwise it calls `navigator.clipboard.write([new ClipboardItem({ "image/png": armed.promise })])`, where `armed.promise` is controlled by the module.
2. The page sends `start({ delivery: "page-promise" })`.
3. **Liveness, not a total timeout.** A 122-grab stitch spends more than 60 s in pacing alone, so there is no fixed total guard.
   - *Capture liveness:* the armed promise stays pending while progress arrives. The coordinator sends progress for every grab and at least once per second while encoding; the promise rejects after `LIVENESS_MS = 10 s` without any progress (SW dead or wedged).
   - *Transfer stall:* once byte frames begin, the promise rejects after `TRANSFER_STALL_MS = 15 s` without a frame.
   - It also rejects on cancel, port disconnect during `running`, `TabChanged`, and the 256 MiB size cap. It always settles.
4. Bytes arrive over the byte channel (§8.7); the page builds the Blob, resolves `armed.promise`, and acks `Written` or `Blocked` (with the `DOMException` name).
5. Whether a browser keeps a long-pending `ClipboardItem` promise valid is browser-specific. P0-2 (Local, Chromium 158 with the strategy forced by a QA build flag) resolves at 3 s, 60 s, and 300 s with the window blurred; P0-15 does the same on Safari (External). A browser that rejects long-pending writes lands in the error HUD, never in a hang.

**Error recovery.** `delivery` retains the PNG before any clipboard attempt (I22). On `Blocked` or `Unavailable`, the HUD shows `Clipboard blocked`, focus moves to `Save PNG`, and `S` or a click sends `saveRecovered(captureId)`: the background saves the retained PNG through `downloads` with no recapture. On the click-armed strategy in a secure context, a ghost `Copy C` retry is also shown (V2); its click is a fresh user activation that arms a new `ClipboardItem` and pulls the retained PNG over the byte channel.

**Lease lifetime.** Released on confirmed success, recovery save, Esc or dismiss, session close, or a 10-minute cap. While the error HUD holds a lease, the page sends a `hold` message every 15 s, because port messages reset the SW idle timer and an idle SW would take the blob with it. If the SW dies anyway, `saveRecovered` after the lazy reconnect returns `gone` and the HUD switches to `Capture interrupted` with `Try again` (§8.8).

### 8.7 Byte channel and Safari Save

`protocol/bytes.ts` is the only path that moves pixels from the background to a page or the popup. Users: click-armed copy, `Copy C` retry, Safari Save, and popup direct capture on click-armed browsers. `tests/arch/hierarchy.test.ts` asserts that only `platform/clipboard.ts`, `platform/downloads.ts`, and the popup entry import it.

- **Framing:** `BytesFrame { transferId, captureId, seq, last, data }`. Chrome and Safari runtime messaging is JSON, so `data` is base64 of ≤ 4 MiB raw (about 5.3 MiB on the wire, far below 64 MiB). Firefox never uses this channel (background clipboard and downloads).
- **Caps and backpressure:** per transfer ≤ 256 MiB (checked before the first frame; otherwise `too-large`); at most 2 unacked frames per transfer (≤ 8 MiB raw in flight); at most 2 concurrent transfers per background, others queued FIFO (≤ 16 MiB raw in flight globally); queued transfers abort with their run. The receiver keeps parts until `last`, builds one Blob, and drops the parts; the 15 s stall timeout applies.
- **Safari Save with an overlay:** Safari has no usable `downloads` API (P0-15 confirms), so the background sends the encoded blob over the byte channel; the page creates an object URL, clicks an `<a download="screenshot.<ext>">` created inside the closed shadow root, and revokes the URL after 60 s or on overlay dispose. JPEG/WebP parts go one transfer at a time.
- **Safari Save on restricted pages:** there is no overlay, so the popup runs a direct visible capture, receives bytes over `lasso/popup@1` with the same caps, and clicks its own anchor; it stays open until the download starts.

### 8.8 Service worker lifetime, offscreen, and concurrency

- **`CaptureId`:** `crypto.randomUUID()` as a branded type on every progress event, frame, page op, and result. The page drops anything with a stale id (I21).
- **Single flight per tab:** `Map<TabId, Session>`, each with at most one `CaptureRun`. A second start while running is rejected (`busy`); different tabs may capture concurrently.
- **Global pacer:** one pacer for every `captureVisibleTab` call across tabs (the quota is per extension). Queued jobs whose signal aborted are skipped without calling the API.
- **Cancellation:** Esc sends `cancel(captureId)`; the run scope aborts; every engine step checks `signal.throwIfAborted()`; disposers restore the page. A cancel after delivery started (clipboard write or download issued) only dismisses the HUD; this commit point is in the copy deck ("Esc dismisses").
- **Tab switched or navigated while waiting:** `tab-capture.captureViewport(tabId, windowId, signal)` checks `tabs.get(tabId)` is still active in `windowId` after the pacer grants the slot (so a grab queued behind another tab's grab re-checks at its turn), and again after the capture resolves. A mismatch discards the frame and fails with `TabChanged`. A top-level `tabs.onActivated` listener also aborts runs whose tab lost activation. Navigation disconnects the session port (new document, new nonce), which aborts the run and skips its queued pacer jobs.
- **Navigation, reload, bfcache, tab close:** the port disconnects when the document goes away; the coordinator aborts the run and releases leases; `tabs.onRemoved` is a second signal.
- **Chrome SW limits:** the SW stops after 30 s without events or API calls, and when a single event or API call takes longer than 5 minutes. A 500-grab stitch lasts about 5 minutes in total, but it is hundreds of short API calls and port messages, and encoding yields per strip and sends at least one progress message per second, so neither limit applies. There is no artificial keepalive during work. Top-level listeners (`commands`, `runtime.onConnect`, `tabs.onRemoved`, `tabs.onActivated`, `downloads.onChanged`) register synchronously at module load.
- **SW killed during `running`:** the page sees its port disconnect during `running`. The overlay does **not** unmount: it closes `PageCaptureScope` (restores scroll, root scroll styles, fixed elements, and capture hiding), keeps `OverlayScope`, and shows the error HUD `Capture interrupted` with primary **`Try again`** (focused). `Try again` reconnects (same nonce) and restarts the same job (mode and document-space rect kept in `overlay-model`) under a new `CaptureId`. `Save PNG` is never offered here, because any in-memory PNG died with the SW. `Save PNG` appears only for failures after a successful encode while the SW is alive and holds the lease (`Clipboard blocked`, `Too large`, `Save failed`). If `browser.runtime?.id` is gone (extension updated or removed), the overlay restores the page and unmounts silently.
- **Chrome downloads through offscreen.** Offscreen documents get only `chrome.runtime`, so the SW owns `downloads`. Flow (owned by `platform/downloads.ts`; wire format in `protocol/offscreen.ts`):
  1. `ensureOffscreen()`: single-flight `offscreen.createDocument({ reasons: ["BLOBS"], url: "offscreen.html", justification })`.
  2. SW → offscreen Blob handoff: `clients.matchAll({ includeUncontrolled: true, type: "window" })` finds the offscreen client, and `client.postMessage({ kind: "make-url", id, blob })` carries the Blob by structured clone. If P0-13 shows the offscreen client is not listed, the fallback is `BroadcastChannel("lasso-offscreen")` with request ids. Runtime messaging is never used for the Blob (JSON).
  3. Offscreen: `URL.createObjectURL(blob)`, then `chrome.runtime.sendMessage({ kind: "url", id, url })` (a string).
  4. SW: `downloads.download({ url, filename, saveAs: false })`; it records `downloadId → { url }`.
  5. SW `downloads.onChanged`: on `complete` or `interrupted`, the SW tells offscreen to revoke the URL. `interrupted` becomes `Save failed`, and the lease stays for `Save PNG`.
  6. The SW closes the offscreen document after 30 s with no live URLs; the offscreen document also revokes any URL older than 5 minutes in case an `onChanged` event was missed.
  P0-13 (Local) verifies steps 2–5 with a 200 MiB blob.
- **Firefox:** the background page has a DOM, so `URL.createObjectURL`, `downloads.download`, and `downloads.onChanged` all run in one context.

### 8.9 Restricted pages and the popup

**Classification** (`injector.classifyUrl` first; the injection error is the final authority):

- `browser-protected`: `chrome:`, `edge:`, `brave:`, `about:`, `view-source:`, `devtools:`, `chrome-search:`, other extensions' pages, `chromewebstore.google.com`, `chrome.google.com/webstore`, `microsoftedge.microsoft.com/addons`, `addons.mozilla.org`, Firefox restricted domains, the built-in PDF viewer, error pages.
- `file-needs-access`: `file:` without "Allow access to file URLs" (`extension.isAllowedFileSchemeAccess()`).
- `styles-blocked`: the overlay could not apply its styles (§8.1).
- `gone`: the tab closed or navigated during injection.

**Popup first paint without a flash.** Before mounting Solid, `popup/main.tsx` awaits in parallel: `tabs.query({ active: true, currentWindow: true })`, `extension.isAllowedFileSchemeAccess()` (only for `file:` URLs), `commands.getAll()`, and the stored `format`, which takes about 1–2 ms. It then classifies the URL synchronously, and the first committed frame shows either the Group 1 rows or the restricted `Notice`. Nothing swaps after first paint. If a later action's injection fails as restricted, the popup replaces Group 1 with the Notice at that moment (a response to the user's click, not a flash).

**Restricted notice.** Warning tone: "Lasso can't run on this page", body "Browser pages and stores are protected". Where `captureVisibleTab` still works with `activeTab` (browser UI pages, other extensions' pages, the PDF viewer), it offers **Copy visible area** and **Save visible area**, which run in the background with no overlay. `file-needs-access` shows "Allow file access", which opens the extension's details page via `tabs.create`.

**Popup direct copy:**

- Background strategies: the popup sends the request and may close.
- `page-promise` (older Chromium, Safari): the popup arms the `ClipboardItem` in its click handler, receives bytes over `lasso/popup@1`, and **stays open**, showing the `CaptureHud` running → done (or error) inline until the write settles. It then closes itself after the standard 2.4 s done hold. If the user dismisses the popup before the write settles, the pending write dies with the popup document; the copy deck says so.

**Shortcut on a restricted page:** there is no popup, so the background sets the badge `!` and the title "Lasso: can't run on this page" on that tab for 4 s with `setTimeout` (the SW is alive because the command event just arrived). No alarms.

### 8.10 Fonts on hostile pages

- Geist and Geist Mono ship as **subset variable woff2** (Latin, digits, and the UI symbols ×, ·, …, arrows), generated by `scripts/subset-fonts.ts` (output committed).
- **Overlay:** the woff2 bytes are inlined, decoded to an `ArrayBuffer`, and registered with `new FontFace("Lasso Geist", buffer, { weight: "100 900" })`. A `FontFace` built from binary data performs no URL fetch, so `font-src` has nothing to block. `fonts.ts` adds each face to `document.fonts`, calls `face.load()`, and keeps the exact `FontFace` objects in a `Set`. On dispose it deletes only those objects; it never calls `document.fonts.clear()` and never touches the page's faces.
- **Never fail render over a font:** mounting does not wait for fonts. The UI renders at once with the token stacks (`"Lasso Geist", ui-sans-serif, system-ui, …` and `"Lasso Geist Mono", ui-monospace, …`). If `load()` resolves, the glyphs swap (widths are measured, so the capsule morph adapts). If construction, `add`, or `load()` throws or rejects (page CSP, Firefox Xray restrictions), `fonts.ts` records `fonts: "system"` and the overlay stays in system fonts with no layout break.
- **P0-8 and M4 agree:** a pass is Geist where the page allows it, or the system fallback where the page blocks it. A broken or missing overlay is the only failure.
- **Popup:** a normal `@font-face` from the extension origin (no page CSP), same family names, so `--v2-font-sans` matches in both contexts.
- **Budget:** fonts add about 60 KB to `overlay.js` (§13 M5 bundle gate).

### 8.11 Trusted Types

Solid templates use `innerHTML` on a `<template>` element. Whether page Trusted Types enforcement reaches extension isolated-world code is disputed (W3C wiki vs a Chromium extensions-group report), so P0-10 decides. If templates are blocked, `src/ui/host/trusted-html.ts` creates a policy named `lasso` when `trustedTypes` exists and routes Solid's `template()` through it via a Vite alias of `solid-js/web`'s template helper (static, compiled HTML only). If the page's `trusted-types` directive also forbids new policy names, the overlay cannot render there and the injector reports it as restricted (popup direct capture).

### 8.12 Modal dialogs, top layer, and focus

- An open modal `<dialog>` makes content outside it inert. A manual popover shown above it in the top layer may still be inert, so visual z-order proves nothing.
- `ui/host/placement.ts` decides where the host lives:
  1. Default: child of `document.documentElement`, shown as a manual popover.
  2. If P0-11 shows the popover is inert while a modal dialog is open: when a `dialog:modal` exists at mount (the one containing `document.activeElement`, else the last in document order), the host is appended inside that dialog, whose subtree is not inert, and `showPopover()` still lifts it above. A `close` listener on that dialog moves the host back to `documentElement` and shows it again.
  3. If neither works, the overlay unmounts and the page is treated as restricted (popup direct capture). This is documented, not hidden.
- **Esc with a page dialog open:** page-input's window capture listener handles Escape first and calls `preventDefault()` and `stopImmediatePropagation()`, so the page dialog does not close while Lasso is active.
- **Focus restoration:** on mount, record `document.activeElement` (the page's, possibly inside the dialog); on dispose, restore focus to it with `preventScroll: true` if it is still connected and focusable.
- **P0-11 (Local Chromium 158; Firefox and Safari External):** with an open modal dialog, and separately with a fullscreen element: a real mouse click on toolbar buttons works; Tab cycles through the overlay's controls; Esc closes Lasso and leaves the dialog open; focus returns to the element focused before; the popover `::backdrop` paints nothing (shutter palette check). The exact behavior of each placement option is recorded.

---

## 9. Deterministic resource lifetime (the `LIFETIMES.tsv` equivalent)

### 9.1 `Scope` contract

`Scope` is our RAII. Its invariants are exact and each has a test in `scope.test.ts`:

1. **LIFO, once.** `defer(fn)` and `adopt(value, dispose)` register disposers that run in reverse order, each at most once.
2. **Shared close.** `close()` is idempotent and shared: the first call starts closing and returns promise `P`; every concurrent or later call returns the same `P`. `P` never rejects. Disposer errors are collected into one `AggregateError` and logged once.
3. **Late acquisition.** Once `signal.aborted` is true or closing has begun, `defer` and `adopt` run the disposer **immediately** (errors logged) and then throw `signal.reason` (an `AbortError`), so the acquiring code path ends at the acquisition line. Example: a capture result or a page `pin` ack that arrives after cancel is released at once and never registered.
4. **Abort links.** A child's signal aborts when its parent aborts. Children close before the parent's own disposers run.
5. **Cross-context timeout.** Disposers marked `crossContext` (page restore ops) get 2 s each; a timeout is logged and does not block the remaining disposers.
6. **Generations.** Page ops carry `CaptureId`. The page keys `PageCaptureScope` by `CaptureId`; `begin(N+1)` first closes any still-open `PageCaptureScope(N)` (restoring the page) before opening N+1; any op whose `CaptureId` is not the current one is acked as `stale` and ignored. A restore from run N that timed out in the background and arrives late therefore cannot touch run N+1 (I21).
7. **No syntax dependency.** `Scope` implements `Symbol.asyncDispose` where the runtime defines it, but code does not use `using` (`@wxt-dev/module-solid` sets `build.target: "esnext"` without lowering, and Safari support is unconfirmed).

### 9.2 Scope tree

```text
Background root
└── SessionScope (tabId, frameId 0, port, documentNonce)   closes on port disconnect, tab removed, newer nonce
    ├── DeliveryScope (per CaptureId lease)               closes on success ack, recovery save, dismiss, 10 min cap, session close
    └── RunScope (per CaptureId)                          closes on finish, cancel, failure
        ├── CompositorScope                               bitmaps, surfaces, PNG stream, part canvases
        └── pacer jobs                                    queued grabs skipped once the run aborts
Page root
└── OverlayScope                                          host, Solid root, Lasso font faces, listeners, timers, focus restore
    └── PageCaptureScope (per CaptureId)                  capture hiding, style ledger (fixed elements, root scroll styles), scroll restore
```

`DeliveryScope` is a sibling of `RunScope` because a lease outlives its run during the error hold.

### 9.3 Resource matrix

| Resource | Owner | Acquire | Release | Must release on | Proof |
|---|---|---|---|---|---|
| `ImageBitmap` per frame or crop | compositor / encode (via pixels) | `decode` | `bitmap.close()` right after draw | draw error, abort, success | Pure backend counter: opened == closed in every compositor test, including abort at each step |
| Band surface, part canvas | compositor | `createSurface` | `release()` (width = height = 0, drop reference) | finish, abort, `full()` | Same harness |
| PNG stream and retained IDAT parts | compositor → delivery | `createPngStream` | dropped after `finish()` hands the Blob to delivery, or on abort | finish, abort | `compositor.test.ts` |
| Encoded output lease | delivery | `deliver` | `release` | success ack, recovery save, Esc, session close, 10 min cap | `delivery.test.ts` with fake timers: exactly once per trigger (I22) |
| Inline styles on page elements (fixed elements, root scroll styles) | style-ledger | first `set` on an element/property | reverse-order semantic restore, once | finish, cancel, failure, disconnect, `pagehide`, next `begin` | happy-dom: per-property `getPropertyValue` + `getPropertyPriority` equal the originals; absent properties removed; unrelated properties changed by the page mid-capture preserved; second restore is a no-op |
| Scroll position | metrics | record original | scroll back | full-page exits | Sweep test |
| Capture hiding attribute | host via chrome-visibility | `hideForGrab` | `showAfterGrab` or scope disposer | every exit | Sweep test: host never left hidden |
| Overlay host, shadow, Solid root, listeners, timers | overlay-host | mount | dispose | Esc, done exit, error dismiss, orphaned runtime, `pagehide` | `host.test.ts`: zero listeners after dispose |
| Lasso `FontFace` objects | fonts | `document.fonts.add(face)` | `document.fonts.delete(face)` for each tracked face | overlay dispose | `fonts.test.ts`: only tracked faces removed; page faces untouched |
| Session port | protocol | `connect` / `onConnect` | `disconnect` | dispose, newer nonce; peer death closes the other side's session scope | `channel.test.ts` with fake ports |
| `AbortController` per run | coordinator | start | abort + drop | cancel, disconnect, tab removed, tab deactivated | `coordinator.test.ts` |
| Pacer slot | pacer | `run` | slot freed in the step's settle handler | throw or abort inside the slot | `pacer.test.ts`: queue never wedges; aborted queued jobs never call the API |
| Byte transfer | protocol/bytes | `send` | last ack, or abort | cancel, disconnect, stall, cap | `bytes.test.ts`: window and global caps never exceeded |
| Offscreen document (Chrome) | downloads | `createDocument` (single-flight promise) | `closeDocument` after 30 s with no live URLs | idle | `downloads.test.ts` |
| Object URL | downloads (offscreen, Firefox background, Safari page, popup) | `createObjectURL` | `revokeObjectURL` | `downloads.onChanged` complete/interrupted, `download()` rejection, 60 s (anchor) or 5 min (offscreen) TTL | `downloads.test.ts` |
| Armed clipboard promise | clipboard (page half) | click handler | resolve with Blob or reject | cancel, disconnect during running, size cap, 10 s without progress, 15 s transfer stall, `TabChanged` | `clipboard.test.ts`: never pending after any terminal event; stays pending across a simulated 6-minute run with steady progress |
| Badge state | action-status | `flag` / `progress` | timer or next start | 4 s timer, run end | `action-status.test.ts` |
| Top-level event listeners | entrypoint | module load | never (process lifetime) | n/a | Registered once; dispatch into the session registry |

---

## 10. UI contract (Redesign v2)

### 10.1 Tokens and recipes

`src/ui/styles/tokens.css` is generated once from Doop (`get_tokens` for `--v2-*`, CSS format) and committed verbatim: surfaces `--v2-ground` (oklch .155) through `--v2-hover-2` (.285), `--v2-field`, `--v2-line(-strong)`, `--v2-ink`/`-2`/`-3`, `--v2-accent` and `--v2-accent-tint`, `--v2-green`, `--v2-red` and `--v2-red-tint`, `--v2-edge`, `--v2-edge-raised`, `--v2-fill-quiet`, `--v2-shade`, `--v2-guide`, `--v2-scrim`, radii (`chip 6`, `card 10`, `window 14`, `row 20`, `group 24`, `pill 999`), type scale (11, 11.5, 12, 12.5, 13, 15, 24, 34). The two shadows from the `lasso-redesign-v2` guide become `--v2-lift` and `--v2-float`; the HUD band measurement (§8.3) reads the `--v2-lift` extent. Derived radii are `calc()` with their parts (capsule inner `calc(18px - 4px)`), per the guide's concentric rule. Sizes are `px`, never `rem` (`rem` follows the page's root font size).

### 10.2 Components (1:1 with the Doop V2 components that v2 uses)

`Capsule` (36 px, 4 px inset, 2 px gap), `Button` (28 px; quiet/primary/ghost/icon; press `scale: 0.96` 200 ms ease-out), `Chip` (meta/key/ghost/inverse/float; pill readout 28 px), `Divider` (16×1), `Segmented` (`size="md"`: 32 px track, used in the popup; `size="sm"`: 28 px track inside the 36 px capsule with its 4 px inset, used for the toolbar inset control, matching Doop's `V2Segmented size="sm"`; sliding thumb 200 ms `cubic-bezier(.23,1,.32,1)`; `<fieldset>` + visually hidden `<legend>`; radios with `aria-checked`; roving tabindex; arrow keys), `PixelLoader` (3×3, 4 px cells, 1.5 px gap; `drive` 650 ms with delays [90,180,270; 0,90,180; 90,180,270], `dots`, `orbit` 950 ms), `Badge` (done emerald check / error muted red ×; pop-in scale .25→1, blur 4→0, 300 ms; reduced motion: opacity-only fade 150 ms), `LoadingState` (loader + shimmer verb + mono timer), `CaptureHud`, `Selection` (locked/hover/drag/member; 8 handles with 24 px hit targets), `HintBar` (`role="status"`), `Notice` (critical `role="alert"`), `Logo` (single-stroke knot, 1.6 px), `PopRow` (40 px), `SettingRow`, `Kbd`, `Icon` (Hugeicons stroke-rounded, inlined SVG, `currentColor`; 16 px in pills, 18 px in rows, 12 px in key chips). The Doop `V2Switch` component is not built: after V1 nothing uses it.

### 10.3 Screens

| Screen | Contract |
|---|---|
| Popup (320 px) | Knot + "Lasso" + shortcut chips with the real binding from `commands.getAll()` ("Set shortcut" when unbound, D17). Group 1: Capture visible area, Pick element, Draw freestyle, Capture full page. **Group 2: only `Format  PNG · JPEG · WebP`** (`Segmented size="md"`), a deliberate delta from Doop frames 02/03 (V1). First paint is already final (§8.9); initial values apply with transitions suppressed until the first frame; only close animates (150 ms ease-in, opacity, 4 px blur, 4 px travel). |
| Quick preview (shortcut) | Capsule top-center at `top: 76px`: `Capture visible area`, `Capture full page` · `Pick element`, `Draw freestyle` · `Close Esc`. Hover-pick and drag-to-draw stay live behind it. Repeating the shortcut while open resets to quick preview unless a capture is running (then ignored). |
| Picker, hover | Steel outline + tint, no scrim; float `SizeChip` with tag and `W × H`; bottom hint bar: "Click to pick", "Shift + Click to add", "Cancel Esc". |
| Picker, locked / multi | Scrim, guide box, 8 handles, dashed member outlines, "N elements" badge; toolbar `[W × H] · Inset [0·8·16·24] · [Copy C] [Save S] [×]` with `Segmented size="sm"`, entering over 220 ms (opacity, scale .95→1, 6 px from the selection edge). |
| Freestyle | Drag: scrim, guide box, float size chip, hint bar. Locked: 8 handles; toolbar `[W × H] · [Copy C] [Save S] · [×]`. |
| Visible / full page locked | Freestyle toolbar layout docked top-center. |
| Capture HUD (07a running, 07b done) | Capsule docked bottom-center at **`bottom: 24px`**, `--v2-lift` shadow. Running: Drive loader + shimmer verb (`Capturing…`, `Stitching 4/12…`, `Encoding…`) + mono timer (100 ms tick, `aria-hidden="true"`) + `Cancel Esc`. Done: badge pop-in, shimmer stops, `Copied to clipboard · 1.6s [W × H]` or the MIME-derived save label, holds 2.4 s (paused while hovered), exits 150 ms ease-in with opacity, 4 px blur, 4 px downward travel. Running → done/error is a width morph (320 ms `cubic-bezier(0.23, 1, 0.32, 1)`, content cross-fade 120 ms with 2 px blur). |
| Capture HUD, error | × badge, two-word cause, primary action focused. `Clipboard blocked`, `Too large`, `Save failed` → primary `Save PNG S` (plus ghost `Copy C` on the click-armed strategy in a secure context, V2). `Capture interrupted`, `Tab changed` → primary `Try again`. Stays until used or Esc. |

### 10.4 Accessibility and motion rules (lint- and build-checked where possible)

- Native `<button>` everywhere; icon-only buttons keep a visually hidden label; hit areas ≥ 24 px.
- `:focus-visible` ring 1.5 px `--v2-accent` (plus a 1.5 px surface gap on filled controls); no focus styles on `:focus` alone.
- `role="toolbar"` on selection capsules. The HUD label is a `role="status"` `aria-live="polite"` region that announces the verb, the result, and on error the cause plus a visually hidden explanation (for example "Clipboard blocked. This page is not secure, so copying is blocked. Press S to save a PNG instead."). The timer is `aria-hidden` and sits outside the live region. On error, focus moves to the primary action (`Save PNG` or `Try again`). `role="alert"` is reserved for critical notices.
- Hover styles only inside `@media (hover: hover)`, applied instantly.
- Motion: every animation and transition sits inside `@media (prefers-reduced-motion: no-preference)`, with one allowlisted exception: under `prefers-reduced-motion: reduce`, transitions and keyframes may animate **only `opacity`** (used by the `Badge` fade). Reduced motion: the loader shows a still chevron frame, shimmer becomes plain text, badges fade, no width morph.
- Never `transition: all`; properties are named.
- `scripts/check-bundle.ts` parses built CSS with PostCSS and fails on: `transition: all` or `transition-property: all`; any `animation`/`transition` outside a `no-preference` block unless it is inside a `reduce` block and touches only `opacity` (keyframes are resolved and checked); `visibility: visible` anywhere in overlay CSS; a host sheet where `:host([data-lasso-hidden])` does not follow `:host`; `delegateEvents(` or `$$click`-style properties in `overlay.js`; a `Portal` import in overlay code; any `debugger` API reference (`chrome.debugger`, `browser.debugger`) in any bundle; bundle sizes over the M5 budgets.

---

## 11. Verification-first workflow and adversarial review

### 11.1 Per-milestone loop

1. **Contract first.** The milestone PR's first commit adds the failing tests for its rows in §4.1, §8, and §9, tagged with their invariant ids.
2. **Implement** to green. Pure ports land in their own commit with no logic edits.
3. **Machine gates** (exit codes and output pasted in the PR): `bun run typecheck`; `bun run test`; `bun run check:tests` (Vitest JSON report: 0 skipped, 0 todo, 0 only, and every invariant owned so far has at least one passing tagged test); `bunx ultracite check` (zero disables, §7.4); `bun run build`, `build:firefox`, `build:safari`; `tests/manifest.test.ts`; `bun run check:bundle`.
4. **Split-context adversarial review.** At least two fresh reviewers per milestone, three for M3. Each receives only the diff, the relevant sections of this plan, and the invariant table, with the instruction: "Assume this change has bugs. Find inputs, orderings, and exits that break an invariant or leak a resource." The implementer does not review; reviewers do not implement; fixes are re-reviewed by a new context. Standing rejection rules: a workaround that needs a paragraph to justify is wrong; a stub or disabled rule to make checks pass is wrong; a test changed to match new output without a listed delta is wrong. Fixed checklist items: Solid reactivity (no destructured props, no reactive reads outside tracking scopes), `CaptureId` gating on every new page op, and no new same-level import outside §6.
5. **Manual browser checks** from the milestone checklist (§11.6): Local items run on Chromium 158 with observed results (screenshots, console output, `verify-capture` output) in the PR; External items are listed with their artifacts and stay open until run.

### 11.2 Trial run first

As Bun did with 3 files, M1 is the thinnest slice that crosses every boundary once. Nothing in M2–M5 starts until M1's review is clean.

### 11.3 Cancellation and fault sweep

For each engine (`visible`, `stitch`, `firefox-rect`), a deterministic harness (fake page session, fake pixel source, pure pixel backend, fake clock) enumerates every `await` point *k* in a run and injects, for each *k*: (a) cancel, (b) a thrown error, (c) a port disconnect, (d) a late acquisition (the awaited resource arrives after abort), (e) a stale restore op from the previous run arriving during the next one. Assertions for every (engine, k, fault): the run ends with the right failure kind; every disposer in §9 ran exactly once; bitmaps opened == closed; surfaces released; the late resource was disposed immediately; the stale op was ignored; the page restore op was sent exactly once (or the port was dead); the host is not hidden; the pacer accepts the next call.

### 11.4 Differential test for the port

`tests/core/geometry.diff.test.ts` (lives until M5): loads legacy `geometry.js` with the existing `loadBrowserModule` approach ([test/load.js](/home/prathamd/Browser%20Extensions/lasso/test/load.js)) and the new `geometry.ts`, runs the 64 fixed cases plus 10,000 seeded pseudo-random inputs per function, and requires identical outputs. It is deleted with the legacy file in M5; the invariant ownership check (§11.5) makes that deletion safe.

### 11.5 Invariant ownership check (replaces any raw test count)

`tests/arch/invariants.test.ts`:

- `tests/arch/invariants.json` maps every invariant (I1–I22) to one or more test titles carrying its `[In]` tag. The test statically scans test files and fails if an invariant has no owner, or an owner title does not exist.
- `tests/core/geometry.legacy-titles.json` is frozen from legacy `test/geometry.test.js`: all 64 titles, including the five generated `screenshotChunks keeps whole device pixels at dpr …` titles. Every title must exist verbatim in `tests/core/geometry.test.ts`.
- `scripts/check-tests.ts` (part of `verify`) reads the Vitest JSON report and confirms at runtime: 0 skipped, 0 todo, 0 only; all 64 legacy titles passed; every invariant tag has at least one passing test.

Deleting the differential test in M5 lowers the raw count, which is expected; the ownership check is what must stay green.

### 11.6 Manual QA protocol (no browser automation)

- **Fixture server:** `bun run serve:fixtures` (`Bun.serve`) serves `tests/pages/*.html` with per-page CSP headers and COOP/COEP for the bench page.
- **Fixtures:** strict CSP (`style-src 'self'; font-src 'none'; require-trusted-types-for 'script'`), shutter (hostile host CSS, checkerboard palette), tall-40k (row markers), lazy images, infinite scroll, sticky header that turns fixed after 200 px, `100vh` hero, scroll-snap (mandatory and proximity), smooth scroll, scroll anchoring, very wide page, RTL page, open modal `<dialog>`, fullscreen element, `http://` page (served on the machine's LAN IP rather than `localhost`, so it is not a secure context).
- **Checklists:** `docs/rewrite/qa-checklist.md`, split into **Local (Chromium 158)** and **External (Firefox 128 ESR, Firefox release, macOS Safari; optional Chrome 120 and Edge)**. Each item lists the fixture, steps, and expected observation.
- **File checks:** every saved output from a QA run is checked with `bun run verify:capture <file> --expect <fixture> --dpr <n>` (dimensions, row markers, palette). The output goes into the PR.
- **DPR on this machine:** Chromium is launched manually with `--force-device-scale-factor=<n>` for 1, 1.25, 1.5, 1.75, 2.

---

## 12. Phase 0: browser verification spike

**Isolation:** branch `spike/phase0` in a separate worktree (`../lasso-phase0`). The spike is a **minimal WXT project** with the same pinned versions (`wxt` 0.21.5, `@wxt-dev/module-solid` 1.1.4 with `delegateEvents: false`, exact `solid-js` 1.9.x, `manifestVersion: 3`), built with `wxt build -b chrome`, `wxt build -b firefox --mv3`, and `wxt build -b safari --mv3`. Checks that depend on compiled output (Solid event wiring, `?inline` CSS, the inline font + `FontFace`, adopted sheets, the closed-root host) run against the `.output/` artifacts, never against hand-written scripts. Fixture pages come from the server in §11.6. Nothing from the spike merges except `docs/rewrite/phase0-results.md` (observed result, browser version, and the decision each check locks). Time box: 2 working days for Local checks; External checks are scheduled on the Firefox and macOS machines with the built artifacts and the checklist.

### 12.1 Gate partition

- **Local:** this machine, Chromium 158.0.8127.88, Bun 1.4.3, Node v26.13.1. Run and recorded here.
- **External:** Firefox 128 ESR, Firefox release, and macOS Safari (optionally Chrome 120 and Edge). Artifacts are built, manifest-checked, and unit-tested here; live runs happen on those machines and are appended to `phase0-results.md`. Until an External result lands, the dependent decision stays on its documented fallback.

| ID | Check | Pass criterion | Where | Locks |
|---|---|---|---|---|
| P0-1 | SW `navigator.clipboard.write` of `image/png`, then Alt-Tab to another app | Pastes in an external app 20/20 | Local | `sw-navigator` clipboard |
| P0-2 | Click-armed `ClipboardItem` promise (strategy forced by a QA build flag) resolved after 3 s, 60 s, and 300 s with the window blurred; `http://` fixture returns `Unavailable` | Results recorded per delay; no hang | Local (Chrome 120–156, Edge: External) | `page-promise` liveness design |
| P0-3 | Firefox `browser.clipboard.setImageData(buffer, "png")` from the background page with no focused browser window | 20/20 pastes on 128 ESR and release | External | `firefox-image-data` clipboard |
| P0-4 | Firefox `captureVisibleTab(windowId, { format: "png", rect })` on the marked fixture: off-viewport rows at non-zero X and Y scroll; zoom 100/110/150%; DPR 1/2; sticky and fixed at scroll ≠ 0; `100vh` hero; restricted pages return a placeholder that size validation detects; max reliable chunk height and area | Markers correct by `verify-capture`; placeholder detected | External | Firefox one-pass on/off; `maxChunkDevicePx` |
| P0-5 | Quota with "start ≥500 ms after previous completion" | 200 consecutive calls, 0 quota errors | Local | Pacer constants |
| P0-6 | Root scroll-style neutralization on snap, smooth-scroll, and anchoring fixtures | Scroll targets honored; styles restored semantically | Local | D9 |
| P0-7 | Style adoption in a closed root on the strict-CSP fixture: standard push; Firefox 128 `wrappedJSObject` push; Firefox release standard push; whether the `<style>` fallback is blocked | Styles apply | Local (Chromium), External (Firefox) | `style-adopter` branches |
| P0-8 | `FontFace(ArrayBuffer)` from the built overlay on the `font-src 'none'` fixture | Geist renders, or system fallback with no broken render | Local (Chromium), External (Firefox, Safari) | Font strategy |
| P0-9 | Built overlay with `delegateEvents: false` in a closed root: clicks and keys fire; DevTools `getEventListeners(document)` shows none from Lasso | Both true | Local | Event strategy |
| P0-10 | Solid template creation in the isolated world on the Trusted Types fixture | Renders, or exact error recorded | Local | Whether `trusted-html.ts` is needed |
| P0-11 | Popover host with an open modal `<dialog>`, and with a fullscreen element: real click, Tab, Esc (dialog stays open), focus restoration; UA popover styles fully reset; `::backdrop` paints nothing | All recorded per placement option | Local (Firefox, Safari External) | `placement.ts` choice |
| P0-12 | Max `OffscreenCanvas` dimension and area in the background context; `convertToBlob` actual `type` for JPEG and WebP; max clipboard image per OS | Numbers recorded | Local (Chromium, Linux), External (Firefox, Safari, Windows, macOS) | `limits`, `encoders`, copy cap |
| P0-13 | SW alive 3 min with 1 Hz port messages; idle disconnect after 30 s and lazy reconnect; port disconnect on navigation, reload, bfcache, close; offscreen Blob handoff via `clients.matchAll` + `postMessage` vs `BroadcastChannel` with a 200 MiB blob; revoke driven by `downloads.onChanged` | All behave as documented | Local | Session and downloads design |
| P0-14 | Restricted matrix: injection error text and `captureVisibleTab` result on new tab page, settings, Web Store, PDF viewer, `file:` without access, `view-source:`, error page; Firefox `about:`, AMO, reader view, PDF.js | Table recorded | Local (Chromium), External (Firefox) | `classifyUrl`, popup direct capture |
| P0-15 | Safari via converter: `scripting`, `commands` (real binding), `captureVisibleTab`, click-armed clipboard incl. long pending, `downloads` availability, page-anchor download, WebP encode type, canvas limits | Table recorded | External | Safari adapters |
| P0-16 | Legacy baseline: shortcut → clipboard latency (20 runs), 10,000 px full page time (legacy debugger path and legacy stitch path), idle memory per tab | Numbers recorded | Local | M5 comparison |
| P0-17 | Shutter fixture with hostile host CSS: visible, element, freestyle, and stitch captures | `verify-capture --palette shutter` finds zero overlay pixels | Local (Firefox External) | I17 approach |
| P0-18 | Keydown with focus inside the closed root reaches the window capture listener with `target === host`; pointermove over Lasso UI has `target === host` | Both true | Local | §8.1 retargeting rules |

Fallbacks: P0-2 long-pending rejections → error HUD with `Save PNG` and `Copy` retry; P0-4 → Firefox uses stitch; P0-7 → `<style>`, then `styles-blocked` (restricted); P0-8 → system fonts; P0-10 → `trusted-html.ts`; P0-11 → placement inside the modal dialog, then overlay-restricted; P0-13 → `BroadcastChannel`. No failure adds a permission.

---

## 13. Milestones (build order; each is one reviewable vertical PR)

### M1 (Phase 1). Scaffold, pure core, ported tests, and the trial slice

**Goal:** prove every architectural seam once with the simplest capture: Chromium, visible area, Save as PNG.

Files: `package.json` (exact pins), `bun.lock`, `wxt.config.ts` (`manifestVersion: 3`), `tsconfig.json`, `vitest.config.ts` (`WxtVitest`), Ultracite outputs (with the legacy `ignorePatterns`), `.gitignore` (`.output/`, `.wxt/`, `.vitest/`); `src/core/{geometry,coords,scope,steps,pacer,modifiers,failure}.ts`; `src/protocol/{envelope,ops,channel}.ts`; `src/platform/{capabilities,injector,tab-capture,pixels,downloads,action-status}.ts` (downloads: Chrome offscreen path and Firefox background path); `src/protocol/offscreen.ts`; `src/image/encode.ts`; `src/capture/{coordinator,select,delivery}.ts` (delivery: `save` only) + `engines/visible.ts`; `src/page/{agent,chrome-visibility}.ts`; `src/ui/host/{host,style-adopter}.ts` + `src/ui/styles/host.css`; `entrypoints/{background.ts,overlay.ts,offscreen/*}` with a placeholder overlay (one "Save visible" button, plain styles). No popup and no `action.onClicked` handler in M1.

Tests: `tests/core/geometry.test.ts` (64 ported), `geometry.diff.test.ts`, `scope.test.ts` (all seven §9.1 invariants), `steps.test.ts`, `pacer.test.ts`, `modifiers.test.ts` (D1), `tests/protocol/channel.test.ts` (nonce binding, stale nonce rejection, lazy reconnect), `injector.test.ts` (dead-port singleton returns `reconnected`), `agent.test.ts` (stale `CaptureId` ops ignored, I21), `coordinator.test.ts` (single flight, cancellation, stale ids), `delivery.test.ts` (save lease released once), `tab-capture.test.ts` (active check before and after, queued grab discarded after a tab switch), `action-status.test.ts`, `encode.test.ts` (MIME relabel), `style-adopter.test.ts` (branch selection with a fake Xray-shaped root), `host-sheet.test.ts`, `tests/manifest.test.ts` (final permission sets, per-browser commands, `manifest_version: 3`, forbidden keys incl. `debugger`; no popup assertion yet), `tests/arch/{hierarchy,ownership,invariants,no-disables}.test.ts`; `scripts/{check-bundle,check-tests,serve-fixtures,verify-capture}.ts`; fixture `shutter.html`.

Expected outcomes and proof:
- 64/64 ported tests and the differential test pass; `check:tests` reports 0 skipped; all 64 legacy titles present.
- `bunx ultracite check` exits 0 with zero disables; `doctor` clean; flags pasted from `ultracite@8.3.1 init --help`; `steps.iterate` carries every sequential async loop.
- Chrome, Firefox, and Safari WXT outputs match §7.2 for M1 (all MV3).
- `check:bundle`: no delegated events in `overlay.js`; inline host CSS present with the hidden rule after `:host`; no `visibility: visible`; no `debugger` API reference.
- Manual, Local (Chromium 158): an untouched tab shows no Lasso script in DevTools; the shortcut injects; "Save visible" on the shutter fixture saves `screenshot.png` and `verify-capture --palette shutter` reports zero overlay pixels; two presses within 500 ms cause no quota error; after 40 s idle (SW stopped), pressing "Save visible" reconnects lazily and saves.
- Failure outcome, Local: on `chrome://settings` the shortcut sets the `!` badge and title, cleared after 4 s; nothing throws in the SW console.
- External: Firefox and Safari artifacts built and manifest-checked; live smoke deferred to M2/M5 runs.

Review gate: 2 adversarial reviewers; focus on scope invariants, pacer wedging, port and nonce lifecycle.

### M2 (Phase 2). Image pipeline, PNG streamer, delivery, clipboard, bytes, settings

Files: `src/core/output-plan.ts`; `src/image/png/{png-stream,crc32}.ts`; `src/image/compositor.ts`; `src/capture/delivery.ts` (complete: leases, recovery, commit point, `copyRecovered`); `src/platform/{clipboard,downloads}.ts` (complete: `sw-navigator`, `firefox-image-data`, `page-promise`, Safari anchor); `src/protocol/bytes.ts`; `src/settings.ts` (`wxt/utils/storage`); `entrypoints/offscreen/main.ts` (complete); `scripts/{bench-png,bench-png-browser}.ts`; `tests/pages/bench/`; fixture `http` page.

Expected outcomes and proof:
- `png-stream.test.ts`: signature; IHDR written at `finish()` with `rowsWritten` (three bands of different sizes → exact summed height); CRC-32 vectors (`IEND` chunk `0xAE426082`, `"123456789"` → `0xCBF43926`); multi-IDAT; round-trip decode (fflate `unzlibSync` + unfilter) reproduces input exactly for 1×1, 3×3, odd widths, and 5,000 rows. `crc32.ts` and `png-stream.ts` contain no bitwise operator and pass `bunx ultracite check`.
- `output-plan.test.ts`: band rows from the 32 MiB budget (3,840 → 2,184; 2,560 → 3,276; 1,280 → 6,553); strips ≤ 4 MiB; part rows; width cap with notice; WebP over 16,383 → PNG; unsupported encoder → PNG plan and label; compressed-cap headroom.
- `compositor.test.ts`: opened == closed bitmaps; surfaces released; rows strictly in order; `full()` at the compressed cap.
- `encode.test.ts` / `delivery.test.ts`: MIME relabel; parts never mixed; lease released exactly once per trigger (I22); `saveRecovered` after a simulated SW restart returns `gone`.
- `clipboard.test.ts`: strategy matrix including `Unavailable` on insecure pages; armed promise stays pending through a simulated 6-minute run with progress every 600 ms and then resolves; rejects after 10 s without progress and after a 15 s transfer stall; size cap; never pending after a terminal event.
- `bytes.test.ts`: frames ≤ 4 MiB raw; window 2; global 2 transfers; queued transfer aborts with its run.
- `settings.test.ts`: legacy `lassoFormat: "jpeg"` migrates to `format: "jpeg"` once.
- `bench:png` (Bun) and `bench:png:browser` (Local, Chromium 158) numbers recorded with high-entropy and real-screenshot inputs (§8.5).
- Manual, Local (Chromium 158): visible capture → Copy, Alt-Tab within 100 ms, paste in an external app; QA flag forcing `page-promise`: copy succeeds after a 3 s delay; `http://` fixture: copy goes straight to `Clipboard blocked`, and `Save PNG` saves with no new `captureVisibleTab` call in the SW log; save of a 200 MiB synthetic blob completes and its object URL is revoked after `onChanged`.
- External: Firefox `setImageData` copy + Alt-Tab (P0-3); Safari anchor save (P0-15).

Review gate: 2 reviewers; focus on PNG correctness, byte framing bounds, lease and object URL leaks.

### M3 (Phase 3). Coverage, engines, and page adapters

Files: `src/core/coverage.ts`; `src/capture/engines/{stitch,firefox-rect}.ts`; `src/page/{metrics,style-ledger,fixed-elements,pick,input}.ts`; coordinator watchers (activation, removal, disconnect); fixtures (tall-40k, scroll-snap, smooth scroll, anchoring, sticky, lazy, infinite scroll, `100vh` hero, wide, RTL).

Expected outcomes and proof:
- Cancellation and fault sweep (§11.3) passes for `visible`, `stitch`, and `firefox-rect`, including late acquisition and stale restore.
- `coverage.test.ts`: the full §8.3 matrix at DPR 1, 1.25, 1.5, 1.75, 2, the property test, and `planRectChunks` at 40,000 px (§8.4).
- `fullpage-40k.test.ts`: exact `IHDR` width and height, every row marker, last marker 39,999, no HUD pixels, at DPR 1 and 2.
- `stitch.test.ts`: pin after every scroll (I5); pacer gaps ≥ 500 ms from completion; bound only grows; 500-grab stop; layout-width crop (D10) including RTL.
- `firefox-rect.test.ts`: chunk sizes from three-argument `screenshotChunks`; 1×1 and mismatched images rejected; decline before commit, failure after.
- `style-ledger.test.ts` / `fixed-elements.test.ts`: treatment follows `treatmentFor`; semantic restore (value and priority per property, absent properties removed, unrelated page edits during capture preserved, second restore is a no-op); the host is never touched.
- `metrics.test.ts`: root scroll styles neutralized and restored semantically (D9).
- `input.test.ts`: retargeting rules (§8.1).
- Manual, Local (Chromium 158) on fixtures: sticky header appears once; `100vh` hero not stretched; lazy and infinite-scroll pages complete up to the stop rules; scroll-snap, smooth-scroll, and anchoring fixtures show no seams; switching tabs mid-stitch fails with `Tab changed`; closing the tab mid-stitch leaves no SW errors; HUD stays visible at `bottom: 24px` during the stitch; 40,000 px PNG is one file verified by `verify-capture` (dimensions, last marker 39,999, zero overlay pixels) at DPR 1, 1.25, 1.5, 1.75, 2; 40,000 px JPEG and WebP save as verified parts.
- External (Firefox): `rect` engine checks from P0-4, or stitch fallback if P0-4 failed.

Review gate: 3 reviewers; focus on coverage exactness, ordering, races, and restore guarantees.

### M4 (Phase 4). Closed Shadow DOM UI and popup (Redesign v2)

Files: `src/ui/styles/*`, `src/ui/host/{fonts,placement}.ts`, `assets/fonts/*`, `scripts/subset-fonts.ts`, `src/ui/components/*`, `src/ui/state/overlay-model.ts`, `src/ui/overlay/*`, `src/ui/popup/PopupApp.tsx`, `src/ui/copy.ts`, `entrypoints/popup/*`, `public/icon/*`, `src/ui/host/trusted-html.ts` only if P0-10 requires it.

Expected outcomes and proof:
- `overlay-model.test.ts`: transition table (preview → hover → locked → pick-add → resizing → running → done/error → closed), illegal transitions rejected, I9 and I11, D12 inset values, `running` renders only the HUD, error kind → action mapping (`Save PNG` vs `Try again` vs `Copy` retry), retry after `Capture interrupted` keeps the job.
- Component tests (happy-dom + Solid render): `Segmented` `sm` 28 px and `md` 32 px; roving tabindex and arrow keys; `aria-checked`; hidden legends; HUD live region announces verbs, results, and causes but not the timer; error focus lands on the primary action.
- `fonts.test.ts`: only tracked faces removed; a throwing `FontFace` leaves the overlay rendering with `fonts: "system"`.
- `check:bundle`: motion gating with the reduced-motion opacity allowlist; all other rules in §10.4.
- `tests/manifest.test.ts`: `action.default_popup` assertion added, completing §7.2.
- Manual, Local (Chromium 158): side-by-side with each Doop frame on page `Redesign v2` (deltas V1–V4 listed in the PR); HUD at `bottom: 24px`; popup first frame shows the stored format and the correct state for normal, restricted, and `file:` pages with no swap after paint (DevTools Performance screenshots); QA flag forcing `page-promise`: popup direct copy stays open until the write settles; reduced motion shows the still chevron frame and opacity-only badges; keyboard-only run of every screen; strict-CSP fixture renders with Geist or with the system fallback, never broken; modal-dialog fixture behaves per the P0-11 decision.
- External: Firefox 128 ESR overlay renders through the `wrappedJSObject` branch; Firefox release through the standard branch; Safari smoke.

Review gate: 2 reviewers plus a design pass against Doop; focus on a11y, focus management, and pixel cleanliness during capture.

### M5 (Phase 5). Integration, cutover, benchmarks, cross-browser QA

Work: delete legacy `background.js`, `content.js`, `capture-pipeline.js`, `fixed-elements.js`, `geometry.js`, `hotkey.js`, `messages.js`, `selection-ui.js`, `popup.*`, `content.css`, root `manifest.json`, `icons/` (moved), `test/load.js`, `test/geometry.test.js`, and the differential test in one commit, together with the legacy `ignorePatterns`; rewrite `README.md` (install, build, test, permissions, browser matrix, shortcut per browser); add a decision note to `docs/windows-resize-behavior.md` for D1; Safari converter build on macOS (External); final `bunx ultracite check` and `doctor`.

Expected outcomes and proof, measured on the shipped build from a fresh profile and reported against P0-16:

| Gate | Target | Where |
|---|---|---|
| Untouched tab | No Lasso script or listener (structural: no `content_scripts`) | Local |
| Shortcut → quick preview visible | ≤ 100 ms median on the fixture page | Local |
| Visible capture → clipboard | Faster than the legacy median; Alt-Tab right after Copy pastes 20/20 | Local |
| 10,000 px full page | Stitch time recorded against legacy debugger and legacy stitch times; HUD band overhead (extra grabs) reported | Local |
| 40,000 px page | PNG is one file with exact dimensions and last marker 39,999 (`verify-capture`) at DPR 1 and 2; JPEG/WebP parts verified; SW peak memory recorded; 1,280 × 40,000 real-screenshot encode ≤ 3 s | Local |
| Shutter | Zero overlay pixels for every capture mode | Local |
| Bundles | `overlay.js` ≤ 160 KB raw (fonts included), `background.js` ≤ 60 KB, popup ≤ 120 KB plus font files | Local |
| Tests | Invariant ownership check green: I1–I22 owned and passing, 64 legacy geometry titles present and passing, 0 skipped/todo/only | Local |
| Lint | `ignorePatterns` holds only generated directories; zero disables | Local |
| Firefox 128 ESR and release | Overlay (both style branches), `setImageData` copy, Firefox one-pass or stitch fallback, `Alt+Shift+S`, fonts or fallback, shutter palette | External |
| Safari (macOS) | Converter build; shortcut, visible capture, click-armed copy, anchor save | External |
| Chrome 120, Edge (optional) | Click-armed copy path; Edge shortcut conflict shows "Set shortcut" | External |

Sign-off rule: M5 merges when every Local gate passes. Cross-browser support is announced per browser only after its External gates are recorded; until then the README lists that browser as unverified.

Review gate: 2 reviewers on the deletion diff to confirm nothing imports legacy code and that every invariant has a passing owner.

---

## 14. Risks (worst first: probability × impact)

| Rank | Risk | P × I | Owner step | Mitigation |
|---|---|---|---|---|
| 1 | External gates land late (no Firefox or Safari on this machine). | High × Medium | P0, M5 | Decisions sit on documented fallbacks until results land; per-browser announcement rule in M5. |
| 2 | Click-armed promise fails on older Chromium or Safari when pending long or after focus moves. | Medium × High | P0-2, P0-15, M2 | Liveness design; error HUD with `Save PNG` and `Copy` retry; the PNG is never lost. |
| 3 | Firefox `captureVisibleTab({ rect })` is unreliable or differs on 128 ESR. | Medium × Medium | P0-4, M3 | Size validation and placeholder detection; selector falls back to stitch. |
| 4 | Firefox strict-CSP pages block overlay styles on 128–152. | Low × High | P0-7, M1 | `wrappedJSObject` branch, `<style>` fallback, then `styles-blocked` with popup direct capture. |
| 5 | Popover host is inert above a page's modal dialog. | Medium × Medium | P0-11, M4 | Placement inside the dialog; else overlay-restricted. |
| 6 | Trusted Types blocks Solid templates. | Medium × Medium | P0-10, M4 | `trusted-html.ts`; else restricted with direct capture. |
| 7 | Stitch seams from page scroll hijacking or fractional DPR. | Medium × Medium | M3 | D9 neutralization, anomaly → hidden mode with repair grabs, property tests, DPR fixtures. |
| 8 | SW killed during a run or error hold. | Low × High | M2, M3 | Progress ≥ 1 Hz; `hold` only during error hold; `Capture interrupted` + `Try again`. |
| 9 | Chromium full page slower than the legacy debugger path. | High × Low | M5 | Locked L1; measured and reported; D4 saves ~100 ms per grab; HUD band adds about 10% more grabs. |
| 10 | Large PNG memory or compressed size. | Low × Medium | M2 | 32 MiB bands, 4 MiB strips, 256 MiB compressed cap with a truncation notice. |
| 11 | Ultracite rules (`no-await-in-loop`, `no-bitwise`) slow M1/M2. | High × Low | M1, M2 | `steps.ts`; arithmetic CRC with measured throughput; no disables. |
| 12 | Shortcut conflicts (Firefox, Edge, possibly Safari). | High × Low | M1, M4 | Per-browser suggested keys; UI shows the real binding and "Set shortcut". |
| 13 | WXT 0.21 or module-solid behavior changes. | Medium × Medium | M1 | Exact pins; manifest snapshot test. |
| 14 | Safari has no `downloads` API. | High × Low | P0-15 | Anchor download over the byte channel. |

---

## 15. Confirmed decisions and non-goals

### 15.1 Raised earlier, now decided by the user

- **Solid 2.0** (root-scoped delegation, Oxc compiler) was raised as simpler; the user locked Solid 1.9 through `@wxt-dev/module-solid` with `delegateEvents: false` (L2). A later upgrade is confined to Level 4 and the build config.
- **Playwright** was raised as a way to automate M3–M5 checks; the user locked manual QA (L2). File-level verification (`verify-capture`) covers what manual runs produce.
- **One-pass Chromium capture behind an optional `debugger`** is impossible (`kFlagCannotBeOptional`); the user locked stitch-only (L1).

### 15.2 Non-goals

- Annotation, editing, PDF export, cloud upload.
- Any debugger-protocol capture path.
- Scrolling inner overflow containers during full-page capture (A4).
- Capturing fixed elements inside closed shadow roots or cross-origin iframes (legacy limit, [fixed-elements.js](/home/prathamd/Browser%20Extensions/lasso/fixed-elements.js) `collectStuck`).
- Horizontally tiled output wider than one canvas (width policy in §8.5).
- Rust/WASM in the main path, a native messaging host, Plasmo, CRXJS, browser automation frameworks.
- An `oxipng`-style post-capture optimizer.
- Mobile browsers, i18n, Safari App Store submission.
- Persisted JPEG/WebP quality settings (quality stays 0.92, as in legacy).

---

## Appendix A. Review findings and where they are resolved

| Finding | Resolution | Sections |
|---|---|---|
| Blocker 1: `debugger` cannot be optional in Chromium | Locked L1: stitch-only on Chromium; no `debugger` in any manifest; no debugger module, engine, scope, popup switch, `vh` probe, or preload; manifest test and `check:bundle` assert absence | Locked decisions, §2.2, §4.2 D3/D8/V1, §7.2, §10.3, §10.4, §15 |
| Blocker 2: source plan truncated at 32,767 px | Coverage separated from output limits; `coverage` owns totals with grab cap, row cap, and compressed cap; `screenshotChunks` called with three arguments; 40,000 px tests assert dimensions and last marker 39,999 | §4.4, §5, §5.1, §8.4, §13 M3 |
| Blocker 3: PNG height unknown, band memory, width, MIME, bench | IHDR built in `finish()` from rows written; 32 MiB bands (3,840 px → 2,184 rows); 4 MiB strips; O(compressed) RAM with a 256 MiB cap; explicit width cap with notice; `blob.type` drives extension and label; high-entropy and real-screenshot bench in Bun and Chromium | §8.5, §13 M2 |
| Blocker 4: shutter defeated by `:host { all: initial !important }` | Hiding rule `:host([data-lasso-hidden])` in the same shadow sheet after `:host`; no inline host style; no `visibility: visible`; host excluded from the fixed-element walker by identity; palette-verified pixels | §8.1, §8.2, §10.4, P0-17 |
| Major 5: stitch HUD overlap and Doop 07a position | HUD stays at `bottom: 24px`; rows written from actual `scrollY` with `lastWrittenDeviceRow`; band rows excluded; gap, stall, and tiny-viewport fallbacks to hidden grabs; final clamped grab hidden; test matrix incl. DPR 1–2 | §8.2, §8.3, §10.3 |
| Major 6: scope invariants, disconnect HUD, SW and offscreen facts | Shared `close()`, immediate disposal on late acquisition, `CaptureId` generations; overlay stays mounted with `Capture interrupted` + `Try again`, distinct from `Save PNG`; 30 s idle and 5 min single-request limits; offscreen has only `chrome.runtime`, exact Blob handoff and SW-owned `downloads.onChanged` | §8.6, §8.8, §9.1, §9.2, P0-13 |
| Major 7: Firefox clipboard, 60 s guard, Safari Save, popup | `browser.clipboard.setImageData`; liveness + transfer-stall timeouts replace the fixed guard; insecure pages go straight to the error HUD; Safari Save over the capped byte channel; popup awaits `tabs.query` + `classifyUrl` before first paint and stays open during click-armed copy | §8.6, §8.7, §8.9, P0-2, P0-3 |
| Major 8: `sender.documentId`, `tabId` in tab-capture, dead-port singleton | Sessions bind on `(tabId, frameId 0, port, documentNonce)`; `captureViewport(tabId, windowId, signal)` checks activation before and after, queued grabs re-check; disconnected singleton reconnects | §8.1, §8.8, §13 M1 |
| Majors 9 and 10: Firefox `rect`, 128 ESR `adoptedStyleSheets`, `FontFace` | Marked-pixel checks at non-zero scroll, zoom, DPR, sticky/fixed, placeholder detection, privileged scroll reset noted; 1827104 c7 `wrappedJSObject` branch for 128–152 (fixed in 153 by 1751346) with `<style>` fallback; binary `FontFace`, tracked faces only, render never fails over fonts | §2.2, §8.1, §8.4, §8.10, P0-4, P0-7, P0-8 |
| Major 11: popover inertness, keydown in closed root | P0-11 tests real click, Tab, Esc, focus; placement adapter; window keydown handled even when `target === host`; pointer hover ignores host targets; handles use their own captured listeners | §8.1, §8.12, P0-11, P0-18 |
| Major 12: contradictory hierarchy rule, ownership | No upward edges, explicit same-level allow-list, DAG check in `hierarchy.test.ts`; single owners for coverage, output limits, delivery | §5.1, §6 |
| Major 13: WXT MV3, storage path, `solid-js` pin, Phase 0 artifact | `manifestVersion: 3` + `--mv3`; `wxt/utils/storage`; exact `solid-js` 1.9.x; Phase 0 runs on a minimal WXT build | §7.1, §7.2, §7.4, §12 |
| Major 14: Ultracite 8.3.1 flags and zero disables | `ultracite@8.3.1` everywhere; `--agents droid` verified; `steps.iterate` for `no-await-in-loop`; arithmetic CRC + `DataView` for `no-bitwise`; `solid` preset is a11y only; legacy `ignorePatterns` removed in M5 | A7, §4.3, §7.4, §13 M1/M2/M5 |
| Major 15: milestone consistency, semantic restore, Firefox shortcut, machine reality | `action-status` in M1; popup assertion added in M4; invariant ownership check replaces counts; semantic style restore tests; Firefox `Alt+Shift+S` with real binding shown; Local Chromium 158 vs External gates | A10, §4.1 I4, §4.2 D17, §7.2, §11.5, §12.1, §13 |
| Minor: `Segmented` sizes | `sm` 28 px inside the 36 px capsule, `md` 32 px in the popup | §10.2, §10.3 |
| Minor: reduced-motion badge vs bundle check | Opacity-only allowlist under `reduce`, enforced by PostCSS parsing | §10.2, §10.4 |
| Minor: error cause, focus target, timer | Cause announced in the status region with a hidden explanation; focus on the primary action; timer `aria-hidden` outside the live region | §10.3, §10.4 |
