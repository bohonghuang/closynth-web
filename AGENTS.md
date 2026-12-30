# AGENTS.md

## Scope

Closynth Web loads the supported synthesis backends through `closynth-cli.backends` and shared frontend policies through `closynth-cli.base`, without loading Clingon. Default playback uses nearest at 32000 Hz.

ROMs are opened locally through the file picker or drag-and-drop. Do not upload them, commit them, or include them in `public/` or `dist/`. Deployments must work at a URL prefix as well as at the origin root; keep asset URLs relative to the Vite base.

Use **+** beside **Playlist** to add local files or open a single HTTP(S) URL. Remote files are fetched by the browser and require CORS permission from the source. A local selection or drop can contain multiple recognized music libraries, or one recognized library with song files. In the latter case, the song files replace the library's built-in list in selection order. Multiple libraries mixed with song files are rejected.

Each library keeps its own list. Use its **+** to append local song files or a single Lisp value or list of song values. Clicking a library plays its first song, or the backend default if the list is empty. Clicking a song again resets it to the beginning. Selecting a library or song starts playback only if playback was already running. Removing the playing library or song stops playback. Search matches both library and song names and shows the parent of every matching song.

## Architecture

- `tools/build-wasm.mjs` builds the static WASM engine and copies the Clysm browser host into `public/engine/`. Do not edit or commit generated engine assets or `dist/`.
- `lisp/bridge.lisp` owns player state, track positions and timers, synthesis settings, event labels, and PCM rendering. Changes to exported JS functions must match `src/protocol.ts`, their Worker callers, and the real-ROM test.
- Channel snapshots enumerate the current player channels. Track views follow live track identity and index, so Nintendo allocation events update both panels without reopening the song.
- `src/engine-worker.ts` owns the engine instance and transport. `src/audio-clock.ts` and `src/audio-worklet.js` exchange PCM directly; the main thread does not carry audio samples. Keep synthesis refill bounded and driven by the audio device clock.
- `src/main.ts` owns browser sessions and audio epochs. Live snapshots follow the audio clock via `src/visual-clock.ts`. Reject stale messages after session or epoch changes, and do not send full event catalogs with every live snapshot.
- `src/panels.ts` renders Channels and virtualized Track events; `src/playlist.ts` owns filtering and the mobile drawer. Keep native scrolling. Use `src/secondary-action.ts` for right-click, long-press, and keyboard equivalents.

## Interaction contracts

- The export button precedes Play on desktop and mobile. A secondary action on Play enters Synth; either primary or secondary activation in Synth returns directly to Play without replacing the audio stream.
- Playback skips failed `event-note-on` events, including timed note-ons. Program changes accept a `continue` restart when the backend offers one; unrecoverable program changes and other event errors propagate. The red badge on Play opens the current song’s ignored note errors; closing the list clears them.
- On mobile, the Playlist menu sits at the left, the logo stays centered, and the Settings gear sits at the right. BPM is shown only when Settings is open; on desktop it remains visible in the toolbar.
- A channel number toggles mute on primary activation and solo on secondary activation.
- Piano gestures use the same `channel-note-on` and `channel-note-off` API as the TUI. Sample the pointer event's actual position without filling in skipped keys. Velocity is the hit depth relative to the key's own height; keep only the latest unrendered hit per channel.
- Track arrows step relative to the current event; event rows jump to the clicked index. Primary activation emits; secondary activation navigates without emitting. Reset the outstanding track timer even when jumping to the current event; an emitted event can then set its own timer.

## Build and verification

Use the checked-in npm lockfile (`npm ci`). `npm run check` runs TypeScript checks. `npm run build` finds `clysm` on `PATH`, builds WASM, checks TypeScript, and bundles `dist/`. It requires Quicklisp with the sibling Closynth systems available to ASDF; `QUICKLISP_HOME` overrides `~/.quicklisp`. `npm run dev` builds the engine before starting Vite, and `npm run preview` serves the built output.

For local work, reuse an existing compatible `public/engine/closynth.wasm` and its matching Clysm host. Do not rebuild Clysm or its dependencies unless the cached engine is missing, is incompatible with the current architecture or dependency/API requirements, or the user explicitly requests a rebuild. Run `npm run build:local` and serve `dist/` with `npm run preview`. This loads the current Lisp bridge at runtime but keeps the cached, compiled waveform DSP for real-time playback. To check changes in `lisp/waveforms.lisp` or `lisp/scope-trigger.lisp` without rebuilding WASM, use `VITE_RELOAD_WAVEFORM_DSP=1 npm run build:local` for functional checks only: interpreted DSP is not suitable for real-time playback or performance measurements. Use `npm run build` for the static release artifact. Never publish the local runtime-loading bundle.

For synthesis or bridge changes, exercise the changed path with the local build. `ROM=/absolute/path/to/pokeemerald.gba node --test tools/test/engine.test.mjs` verifies the static WASM artifact; run it against a fresh artifact when a full build is required. This test needs a local ROM that contains song `390`; do not replace it with a bundled asset. For changes to PCM refill, the Worklet, or visual timing, run `node --test tools/test/audio-clock.test.mjs` with a Node version that supports TypeScript type stripping. For UI changes, inspect and exercise the affected controls in a browser; check a narrow touch viewport when changing responsive layout or gestures.
Set `SDAT` and `BCSAR` to local Nintendo archives to additionally exercise Nitro and Citrus PCM production at the Web defaults.

## GitHub Pages

`.github/workflows/pages.yml` builds on pushes to `main` and can also be run manually from `main`. It installs Quicklisp and the latest Clysm GitHub release, cloning dependencies from their default branches. Set the repository Actions secret `CLOSYNTH_DEPS_TOKEN` to a fine-grained token with read-only Contents access to the private repositories listed in the workflow's authenticated clone loop. The workflow plays samples from the cloned repositories against the built WASM before publishing.

Set Pages source to **GitHub Actions** and allow `main` in the `github-pages` environment. The workflow publishes only `dist/`, force-replaces `gh-pages` with a single commit, and deploys the same artifact through Pages. A push made with `GITHUB_TOKEN` does not itself trigger a Pages build.

## Commits

After verification, commit the task's changes in every repository you modified, then push each commit from its current branch before replying. Include only changes made for the task; leave unrelated work untouched. Do not switch branches or force-push. If a push fails, leave the commit on its current local branch and report the error.
