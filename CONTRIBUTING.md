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

This isolates capture, pacing and decoding. It does not exercise React or Pi's transport. For JPEG, simulated links delay each response by propagation and payload size; they do not model congestion control.

### Compare event-driven JPEG with MoQ video

The optional MoQ probe needs a **trusted, disposable** directory outside the checkout. Install [`@moq/net`](https://www.npmjs.com/package/@moq/net) there and place the checksum-verified [moq-relay 0.22.4](https://github.com/moq-dev/moq/releases/tag/moq-relay-v0.22.4) executable at `$deps/moq-relay`. The client is bundled locally with the esbuild installed by Pi's development dependencies. Neither MoQ component is needed by the plugin.

```sh
deps=$(mktemp -d)
npm install --prefix "$deps" --ignore-scripts --no-audit --no-fund @moq/net@0.22.2
# Put the verified executable in "$deps" before continuing.
node test/stream/probe.ts --moq="$deps" --quick
node test/stream/probe.ts --moq="$deps"
```

This runs alternating `event` and `moq` trials for each link. The probe starts a fresh loopback-only relay with a generated certificate per video trial. It pins the certificate in both clients, requires `moq-transport-22` over WebTransport, and disables WebSocket fallback. The anonymous `demo` namespace is **only for synthetic data**. No relay, extension or video stream is added to Pi.

Both modes start with the same CDP JPEG capture. A separate local page feeds those frames into WebCodecs in real-time H.264 mode (2.5 Mbit/s target, hardware preferred, no guarantee of hardware acceleration). Each keyframe starts a new MoQ group. The subscriber decodes directly into a canvas without a playout buffer. Use Chromium with AVC encode and decode support.

The video link delays QUIC packets in both directions between relay and viewer. The constrained downlink serializes UDP payloads at 5 Mbit/s and drops packets above 250 ms of queued data. Input follows the same separate simulated path in both modes. `mbps` counts media payload; `udpMbps` includes QUIC overhead on the subscriber downlink. `movingPSNR` compares a moving text crop with a lossless reference aligned by the frame marker. Setup time, Node and relay CPU are excluded. Results compare complete delivery paths, not the isolated effect of QUIC versus another transport.

## Publish a release

Keep `package.json`, `package-lock.json`, `plugin.json` and the changelog on the same version. Run the checks above and inspect `npm pack --dry-run --ignore-scripts`. Publish a GitHub Release tagged `v<version>` from a commit on `main`. Mark a prerelease version such as `v1.2.0-rc.1` as a GitHub prerelease. Stable releases publish to npm’s `latest` tag; prereleases use `next`. Drafts and tag pushes alone do not publish.

The npm package’s [trusted publisher](https://docs.npmjs.com/trusted-publishers/) must allow **npm publish** from GitHub Actions in `rolandkakonyi/pi-roam-browser`, workflow **publish.yml**, with no environment. The workflow uses OIDC and public provenance, not a stored npm token. Verify the published version with `npm view pi-roam-browser@<version> version`.

## Where to make changes

- `pane.tsx`, `screen.tsx` and `use-browser.ts`: controls, pointer coordinates and frame polling.
- `access.ts` and `server.ts`: caller authorization and the server-side entry point.
- `engine.ts` and `browser-page.ts`: profile lifetime, tab isolation, takeover and Playwright actions.
- `protocol.ts`, `contract.ts` and `worker.ts`: command schemas and agent tools.

Keep pull requests focused. Describe the behavior someone can reproduce, cover it with a regression test when practical, and include the checks you ran. Use synthetic data for screenshots and remove local paths, private URLs and sign-in information. Changes to user-facing behavior belong in the README and the unreleased section of the changelog.
