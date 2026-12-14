<div align="center">

# Lasso

**Precise screenshots without leaving the page**

`lasso` · Manifest V3 · Chromium · Firefox · Safari (MV3)

</div>

> **Capture without leaving the page.** Hover to pick one or more elements, drag a region, lock the viewport, or stream a full-page PNG. Copy to the clipboard or save a file — no accounts, no uploads, no backend.

Lasso v2 is a ground-up rewrite with a deliberately small footprint:

- **Zero idle cost.** No content scripts and no `<all_urls>`. The overlay is injected only when you press the shortcut or use the popup.
- **Focus-safe clipboard.** Copy keeps working after Alt-Tab: Chrome writes from the service worker, Firefox from its background page, and older Chromium and Safari use a click-armed `ClipboardItem` kept alive by capture liveness.
- **No 32,767 px ceiling.** Full-page PNGs stream into one file while the page scrolls; the output height is only known at the end. JPEG/WebP split into parts at encoder limits, and an early stop always shows a notice.
- **Redesign v2 UI.** A SolidJS overlay in a closed Shadow DOM, including the Agentic Capture Loader and the bottom-docked capture HUD.

## Capture modes

| Mode | How to start | What it does |
| --- | --- | --- |
| **Preview** | Toolbar button or shortcut | Dimmed overlay: pick an element, Shift+click to add more, or drag a region. |
| **Visible** | Popup → Visible | Locks the current viewport; resize, then copy or save. |
| **Full page** | Popup → Full page | Streams the whole page into one PNG, or parts for JPEG/WebP. |
| **Pick** | Popup → Pick | Hold `Ctrl` to target a nested element. Click to lock it, or `Shift`+click to add it to the selection. |
| **Freestyle** | Popup → Freestyle | Drag a custom box on the page. |

While a selection is locked, `Ctrl+C` copies it and `Ctrl+S` saves it (`Cmd` on macOS). `Esc` cancels. Centered resize uses `Ctrl` on Windows/Linux and `Option` on macOS; `Shift` preserves the aspect ratio, and both combine.

## Install an unpacked build

```sh
bun install
bun run build            # Chromium
bun run build:firefox
bun run build:safari
```

Then load the generated directory:

- **Chromium (120+):** open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select `.output/chrome-mv3`.
- **Firefox (128 ESR+):** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `.output/firefox-mv3/manifest.json`.
- **Safari (macOS, MV3):** run the build, then `xcrun safari-web-extension-converter .output/safari-mv3` on a Mac. This step cannot run on Linux.

## Development commands

| Command | Purpose |
| --- | --- |
| `bun install` | Install the pinned toolchain. |
| `bun run dev` | WXT dev server for Chromium with hot reload. |
| `bun run build` | Build Chromium MV3 into `.output/chrome-mv3`. |
| `bun run build:firefox` | Build Firefox MV3 into `.output/firefox-mv3`. |
| `bun run build:safari` | Build Safari MV3 into `.output/safari-mv3`. |
| `bun run test` | Vitest suite with a JSON report for the ownership checks. |
| `bun run verify` | Full gate: typecheck, lint, test, test ownership, all three builds, bundle budget. |
| `bun run bench:png` | PNG stream throughput and peak RSS (`-- --quick` for a short pass). |
| `bun run serve:fixtures` | Serve `tests/pages/*.html` with fixture CSP headers for manual QA. |
| `bun run verify:capture` | Check a saved PNG against a fixture: dimensions, row markers, palette. |

`bun run verify:capture` takes a file: `bun run verify:capture shot.png --expect tall-40k --dpr 2`. Manual browser QA checklists live in `docs/rewrite/qa-checklist.md`; automation never drives a browser.

## Permissions

| Permission | Chromium | Firefox | Safari | Why |
| --- | --- | --- | --- | --- |
| `activeTab` | yes | yes | yes | Capture only the tab you invoked Lasso on. |
| `scripting` | yes | yes | yes | Inject the overlay on demand. |
| `downloads` | yes | yes | no | Save files; Safari uses an in-page anchor download instead. |
| `clipboardWrite` | yes | yes | yes | Copy PNGs to the clipboard. |
| `storage` | yes | yes | yes | Remember the export format. |
| `offscreen` | yes | no | no | Turn the encoded Blob into an object URL for `downloads`. |

There is **no** `debugger`, **no** `<all_urls>`, and **no** `content_scripts` declaration. Lasso sends no page content anywhere.

## Shortcuts

| Browser                | Default binding                             |
| ---------------------- | ------------------------------------------- |
| Chrome / Edge / Safari | `Ctrl+Shift+S` (`Command+Shift+S` on macOS) |
| Firefox                | `Alt+Shift+S`                               |

Firefox owns `Ctrl+Shift+S` for its screenshot tool, and Edge owns it for Web capture, so the default is per browser. The popup always shows the **real** binding from `commands.getAll()`; if it is unset or conflicting, the popup offers **Set shortcut**.

## Browser support

Per the v2 sign-off rule (§13 M5), a browser is announced only after its external gates are recorded. Until then it is listed as unverified:

| Browser | Status |
| --- | --- |
| **Chromium 120+** | **Verified locally.** Build, manifest, unit, bundle, and benchmark gates pass on the Chromium 158 host; manual browser QA is ready to run. |
| **Firefox 128 ESR+** | **Unverified live.** Built, manifest-checked, and unit-tested here; live cross-browser verification is pending an external Firefox machine. |
| **Safari MV3** | **Unverified live.** Built, manifest-checked, and unit-tested here; converter build and live verification are pending a macOS machine. |

## License

MIT © [Pratham Dubey](https://github.com/prathamdby), 2026. See [LICENSE](LICENSE).
