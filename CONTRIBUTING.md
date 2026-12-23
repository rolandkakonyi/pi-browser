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

### Probe extension action popups

Run `node test/popup/probe.ts` separately. Add `--preview` to watch the scripted receiver or `--save=/path/to/empty-directory` to save two receiver screenshots. The probe loads only the unpacked test extension in disposable, sandboxed headless Chromium. A second browser displays the popup's CDP screencast over a still of the underlying tab and forwards clicks and keys. No Pi instance, desktop capture or OS input is involved.

- The fixture uses only `activeTab` and `scripting`. It checks access to two tabs with the same URL, including a deliberate request against the background tab. On Chromium 161 the foreground tab receives the grant instead. The probe maps tab IDs to page targets and checks which tab Chromium actually selected.
- Opening the popup URL as a regular tab does not grant access. Closing the action popup does not revoke access: it survives same-origin navigation but not a change of origin.
- Compare the native select with a fixture that opts into `appearance: base-select`. Green pixels mark options painted in the popup. The probe checks keyboard selection in the first case, pointer selection in the second and a change event in both. It reports whether tab switches, outside page clicks and Escape dismiss the popup, then explicitly closes any remaining target.

### Compare one window per conversation

Run `node test/popup/routing.ts`. Each case starts a fresh disposable persistent context so no earlier `activeTab` grant carries over. Two same-URL tabs, A and B, share that context. The probe maps the Playwright pages to Chromium tabs and windows, checks which title the popup can read by script injection and clicks its Apply button to verify which title actually changes.

- In one window, requesting inactive A grants access to active B and edits B.
- With one tab per window, requesting either A or B grants access to and edits only the requested tab. The popup’s active `currentWindow` query agrees with the grant.
- In headless Chromium 161, the popup’s active `lastFocusedWindow` query still selects B, even for an action on A after `a.bringToFront()`. Background and foreground here refer to that query, not OS focus. Extensions using it instead of `currentWindow` can select the wrong tab.

These probes rely on a known popup URL, experimental Chromium extension commands and non-flat CDP sessions. Separate windows do not isolate extension permissions or profile data. The probes do not establish safe routing for arbitrary extensions or enable extensions in the plugin.

### Try the private toolbar in disposable Pi Roam

This branch is an experiment, not an extension manager. The normal server doesn't supply an extension directory and rejects popup commands. Only `test/popup/trial.ts` injects the synthetic fixture path into a temporary copy of the server. No user extension, desktop capture, real clipboard or live Pi instance is needed.

```sh
node --import @earendil-works/pi-roam/v1/testing/register --test test/popup/toolbar.ts
node --import @earendil-works/pi-roam/v1/testing/register --test --test-name-pattern='private extension popup' test/e2e.ts
```

Set `POPUP_SCREENSHOT` to a new PNG path on the second command to capture the synthetic pane with its address hidden. The test opens two private sessions in one project at the same loopback URL, clicks **Popup probe** beside the address, types a note and clicks Apply in the native popup stream. Verify the title changes only in the intended conversation. The title is page content and will be visible to Pi after Resume.

- The trial opens each pane-created tab in a separate window of one sandboxed persistent Chromium context. This fixes neither `lastFocusedWindow` nor arbitrary extensions. The fixture uses `currentWindow` and caches one tab ID. The server checks its window and index against the active tab target before streaming. Site-created windows and tabs still follow Chromium's normal behavior.
- Opening always pauses Pi across the project, even in collaborative mode. One action at a time; it requires a private local owner session and no project browser grants. Popup JPEGs ride the pane's existing state poll, not a second request loop. Input is limited to clicks, simple typing and navigation keys. This is not a general keyboard, IME or native menu bridge.
- Escape, an outside click, switching tabs, navigation, Resume and losing the viewer dismiss the popup. Unwatched streams expire after three seconds. The trial uninstalls the fixture rather than relying on dismissal to revoke `activeTab`. A failed uninstall closes the project context. Dismissal alone never resumes Pi. The profile and fixture are disposable; crash recovery and arbitrary extension permissions are out of scope.

## Publish a release

Keep `package.json`, `package-lock.json`, `plugin.json` and the changelog on the same version. Run the checks above and inspect `npm pack --dry-run --ignore-scripts`. Publish a GitHub Release tagged `v<version>` from a commit on `main`. Mark a prerelease version such as `v1.2.0-rc.1` as a GitHub prerelease. Stable releases publish to npm’s `latest` tag; prereleases use `next`. Drafts and tag pushes alone do not publish.

The npm package’s [trusted publisher](https://docs.npmjs.com/trusted-publishers/) must allow **npm publish** from GitHub Actions in `rolandkakonyi/pi-roam-browser`, workflow **publish.yml**, with no environment. The workflow uses OIDC and public provenance, not a stored npm token. Verify the published version with `npm view pi-roam-browser@<version> version`.

## Where to make changes

- `pane.tsx`, `screen.tsx` and `use-browser.ts`: controls, pointer coordinates and frame polling.
- `access.ts` and `server.ts`: caller authorization and the server-side entry point.
- `engine.ts` and `browser-page.ts`: profile lifetime, tab isolation, takeover and Playwright actions.
- `protocol.ts`, `contract.ts` and `worker.ts`: command schemas and agent tools.

Keep pull requests focused. Describe the behavior someone can reproduce, cover it with a regression test when practical, and include the checks you ran. Use synthetic data for screenshots and remove local paths, private URLs and sign-in information. Changes to user-facing behavior belong in the README and the unreleased section of the changelog.
