# Contributing to Pi Roam Browser

Use [Issues](https://github.com/rolandkakonyi/pi-roam-browser/issues) for bugs and proposals. For a security concern, [report privately](SECURITY.md). Discuss broad changes to profile sharing, agent permissions or takeover before implementing them.

## Run locally

Use Node.js 26.15.1 or later and npm. Clone your fork and run these commands from its root:

```sh
npm ci --ignore-scripts
npm exec -- playwright install chromium --no-shell
npm run check
npm test
npm run test:page
npm run test:e2e
```

On Linux, use `npm exec -- playwright install --with-deps chromium --no-shell` if system libraries are missing. If Chromium reports **No usable sandbox**, check [Chromium's guidance on user namespaces](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md). Keep sandboxing enabled.

The tests use disposable profiles, loopback sites and a scripted model. They do not need a personal browser session or model credentials. The end-to-end suite launches Pi Roam, a browser for its UI and a second browser for the streamed page.

### Compare stream pacing and resolution

Run `node test/stream/probe.ts` separately on an otherwise idle machine. It writes the results, a lossless reference and receiver images to a new temporary directory. `--quick` runs only the warmups. The full probe interleaves five measured trials per mode after a warmup, with fresh sandboxed Chromium processes for every trial.

The source animates text at 800×600 CSS pixels. A second browser at 2× density requests the latest JPEG (quality 88) over loopback, with no overlapping requests. Compare modes within the same link:

- `poll` models the pane's 30 Hz active / 5 Hz idle timer with an image element. `event` uses the same element but requests immediately after decoding. If the revision hasn't changed, the server holds that request for the next frame or 200 ms.
- `canvas` uses event delivery with `createImageBitmap` and a canvas. `retina` also captures at 2× density, preserving the CSS viewport but changing the source device pixel ratio.
- Local trials compare all four. The other trials compare polling with event delivery at 16 ms and 50 ms added round-trip time and at 50 ms with a 5 Mbit/s payload limit.

The receiver reads a pixel marker on animation ticks. FPS counts distinct sampled frames, not physical display refreshes. Latency runs from sending each of five synthetic keys to seeing its updated marker. The probe checks the final application result across runs and reports text-crop PSNR against the 2× reference, JPEG payload rate and approximate combined Chromium CPU cores (excluding Node).

This isolates capture, pacing and decoding. It does not exercise React, Pi's transport, real packet loss or video codecs. Simulated links delay each response by propagation and payload size; they do not model congestion control.

### Sample the Pi pane

Run a single local trial against the checked-out plugin:

```sh
node --import @earendil-works/pi-roam/v1/testing/register --test test/stream/pane.ts
```

This launches a disposable Pi Roam server and sandboxed Chromium for the host and the streamed fixture. The `PANE` JSON records the active renderer (`canvas` or `img`), distinct image markers sampled at animation ticks, and nine key-to-pixel timings including Playwright dispatch. `decoding` counts ticks where the image element has no readable frame while loading, not the time spent decoding. A canvas keeps the previous frame available. It checks click coordinates, device-pixel stripe contrast and the final application result. It does not measure physical display refreshes. Set `PI_BROWSER_DEVICE_SCALE=2` for an independent HiDPI check.

For a comparison, use the same test files, dependencies and machine for both plugin revisions. Run one fresh process per trial, warm up each revision once and alternate baseline and candidate at least five more times. Compare only matching output hashes and execution contexts.

### Test the optional video connection

With a trusted moq-relay 0.22.4 binary available, run the two loopback tests separately:

```sh
export PI_BROWSER_MOQ_RELAY=/absolute/path/to/moq-relay
node --test test/moq/relay-auth.ts
node --import @earendil-works/pi-roam/v1/testing/register --test test/moq/pane.ts
```

These use temporary ports, generated certificates, one-use relay grants and synthetic pages. The pane test needs an H.264-capable Playwright Chromium with WebTransport. It checks decoded colors after mouse and keyboard input, manual and failure fallback to JPEG, and tab switching. The regular suites need no relay.

### Private action contract

`PI_BROWSER_ACTION` names a flat directory of regular local files, no links or subdirectories. Use ASCII letters and digits, hyphens and underscores in file stems, starting with a letter or digit. Extensions: `.html`, `.js`, `.css`, `.png`, `.json`. Minimal example `manifest.json`:

```json
{
  "manifest_version": 3,
  "name": "Reviewed local action",
  "version": "1.0",
  "permissions": ["activeTab", "scripting"],
  "action": { "default_popup": "popup.html" }
}
```

- `scripting` is optional. Only `description` and `action.default_title` may be added. No host permissions, background workers, content scripts, optional permissions or custom security policy. The popup must be a local HTML file in this directory. Use local script files, not inline JavaScript. The plugin applies a restrictive extension-page CSP. Invalid configurations leave actions disabled or fail on opening.
- Use `chrome.tabs.query({ active: true, currentWindow: true })` once in the popup and retain the returned tab ID, **not** `lastFocusedWindow`. Do not change other tabs, navigate the popup or run side effects on load. The plugin checks Chromium's native popup view, window, index and granted URL before forwarding input, not the extension's subsequent choices. Routing checks happen after extension code starts. Only trusted code is supported.
- When configured, each pane-created tab in the project profile gets its own Chromium window. Site-created tabs and windows follow Chromium's rules; ambiguous targets aren't supported. One popup per project streams to the opening pane. Popup frames and dismissal wake the same state request as page frames. Clicks use the popup’s CSS dimensions even with 2× capture. The pane forwards clicks, simple typing and navigation keys, not IME, clipboard shortcuts or native menus.
- Escape, outside clicks, tab changes, page navigation, Resume and viewer loss dismiss the popup. Unwatched streams expire after three seconds. Each invocation uses a fresh unpacked path, not a stable extension ID. The plugin uninstalls on dismissal and closes the context if unload is uncertain. Startup checks for unexpected unpacked extensions before exposing tabs.

## Publish a release

Keep `package.json`, `package-lock.json`, `plugin.json` and the changelog on the same version. Run the checks above and inspect `npm pack --dry-run --ignore-scripts`. Publish a GitHub Release tagged `v<version>` from a commit on `main`. Mark a prerelease version such as `v1.2.0-rc.1` as a GitHub prerelease. Stable releases publish to npm’s `latest` tag; prereleases use `next`. Drafts and tag pushes alone do not publish.

The npm package’s [trusted publisher](https://docs.npmjs.com/trusted-publishers/) must allow **npm publish** from GitHub Actions in `rolandkakonyi/pi-roam-browser`, workflow **publish.yml**, with no environment. The workflow uses OIDC and public provenance, not a stored npm token. Verify the published version with `npm view pi-roam-browser@<version> version`.

## Where to make changes

- `pane.tsx`, `screen.tsx` and `use-browser.ts`: controls, pointer coordinates and frame requests.
- `access.ts` and `server.ts`: caller authorization and the server-side entry point.
- `engine.ts` and `browser-page.ts`: profile lifetime, tab isolation, takeover and Playwright actions.
- `protocol.ts`, `contract.ts` and `worker.ts`: command schemas and agent tools.

Keep pull requests focused. Describe the behavior someone can reproduce, cover it with a regression test when practical, and include the checks you ran. Use synthetic data for screenshots and remove local paths, private URLs and sign-in information. Changes to user-facing behavior belong in the README and the unreleased section of the changelog.
