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

### Probe macOS window capture

On macOS 14.2 or newer with Swift and Screen Recording permission for the launching app, run these separately from the repository root:

```sh
node test/window-stream/probe.ts --preview
node test/window-stream/probe.ts --main-only
```

Leave the 900 × 640 test window in front and stationary for about ten seconds. A disposable Chromium profile opens a loopback page and a bundled test extension opens its toolbar popup three times. The orange popup should appear in the read-only preview; the floating magenta cover should not. The `--main-only` control verifies that the native popups open but their pixels disappear when child-window capture is disabled. Pass `--save=/path/to/new.jpg` to the preview command to keep one verified popup frame.

This is a manual capture test, not a plugin mode. Playwright drives only the receiving page. The captured browser runs without a debugging connection, and the probe does not forward input or request macOS permissions.

## Publish a release

Keep `package.json`, `package-lock.json`, `plugin.json` and the changelog on the same version. Run the checks above and inspect `npm pack --dry-run --ignore-scripts`. Publish a GitHub Release tagged `v<version>` from a commit on `main`. Mark a prerelease version such as `v1.2.0-rc.1` as a GitHub prerelease. Stable releases publish to npm’s `latest` tag; prereleases use `next`. Drafts and tag pushes alone do not publish.

The npm package’s [trusted publisher](https://docs.npmjs.com/trusted-publishers/) must allow **npm publish** from GitHub Actions in `rolandkakonyi/pi-roam-browser`, workflow **publish.yml**, with no environment. The workflow uses OIDC and public provenance, not a stored npm token. Verify the published version with `npm view pi-roam-browser@<version> version`.

## Where to make changes

- `pane.tsx`, `screen.tsx` and `use-browser.ts`: controls, pointer coordinates and frame polling.
- `access.ts` and `server.ts`: caller authorization and the server-side entry point.
- `engine.ts` and `browser-page.ts`: profile lifetime, tab isolation, takeover and Playwright actions.
- `protocol.ts`, `contract.ts` and `worker.ts`: command schemas and agent tools.

Keep pull requests focused. Describe the behavior someone can reproduce, cover it with a regression test when practical, and include the checks you ran. Use synthetic data for screenshots and remove local paths, private URLs and sign-in information. Changes to user-facing behavior belong in the README and the unreleased section of the changelog.
