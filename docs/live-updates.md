# Live updates: push to main, Cockpit updates itself

Status: plan, nothing built. Written 2026-12-08 against v0.12.0 (protocol 2.55).

## The goal

Today a change only reaches my desktop after a release: `pnpm release`, push the
tag, wait for CI, publish the draft, restart the app.

After this, it works like a website: I merge into `main`, and a few minutes later
my Cockpit on the Mac and the PC is running it. No release, no tag, nothing to
think about.

## The idea in one paragraph

Cockpit is split in two:

- **The app**: Electron plus the few native parts (the database driver, the
  terminal). This is what the installer puts on the machine. It almost never
  changes.
- **The code**: the screens, the core and the Electron main process. This is what
  changes all the time. In the last three releases, *every* change was here.

The app learns to download the newest code and run it. A real release is only
needed when the app itself changes, which is rare.

## What stays exactly the same

**How I work.**
- `pnpm dev`, `pnpm daemon`, the dev core on 7718: unchanged. Dev never uses
  downloaded code.
- Working on `dev`, opening a PR, merging into `main`: unchanged. Merging is what
  ships.
- `pnpm release` still exists, for the rare real release.
- The server core keeps deploying itself from `main` as today.

**The quality of what runs.**
- The downloaded code is the same build as a release: the same `vite build`, the
  same `bundle:core`, the same files. Only the delivery changes.
- The native parts, Electron and the Mac signature are untouched. They stay in the
  installed app.
- The core still restarts only when it is safe (see below), and the window still
  says when the core is behind.

## How it works

1. I merge into `main`.
2. A GitHub workflow runs `pnpm typecheck`. If it fails, nothing ships.
3. It builds the code (about 3 minutes, no notarization needed), signs it, and puts
   it on one GitHub release called `live`, replacing the previous one.
4. Cockpit checks `live` every 30 minutes and at launch. A new version downloads in
   the background (about 2 MB).
5. **The window** reloads itself at a quiet moment.
6. **The core**: new code means restarting the background service, which closes
   open terminals and dev servers. So it restarts by itself only when nothing is
   running (no turn, no terminal, no dev server). Otherwise a small
   "Update ready" button on the bar does it when I choose.

## What we build

Five small steps, in order. Each one works on its own.

1. **The app runs code from a folder.** A small starter file picks which code to
   run: the newest downloaded one, or the copy that came with the installer. It
   checks the code's fingerprints before running it. Two small fixes so the code
   still finds the native parts from that folder. Settings › Service shows which
   code is running.
2. **One last real release (0.13.0)** that contains step 1. From then on, pushes
   are enough.
3. **The workflow** (`.github/workflows/live.yml`): on push to `main`, typecheck,
   build, sign, upload to `live`.
4. **Download and reload**: check `live`, download, verify, reload the window.
5. **Core restart when idle**, plus the "Update ready" button.

## What we deliberately do not build

To keep it simple:

- No update server: one GitHub release, overwritten each time.
- No channels or beta rings: `main` is the only track.
- No partial or file-by-file updates: the whole code each time, it is 2 MB.
- No version numbers for the code: it is named by its commit.
- No change to how the server core is deployed.
- No new settings screen: one line in Settings › Service, and a "Go back to the
  previous version" button there.

## Safety

- **Only my workflow can ship code.** Each update is signed with a private key that
  lives only in the GitHub workflow's secrets. The app knows the matching public
  key and refuses anything not signed by it. Someone who took over the download
  location still could not push code.
- **A broken update undoes itself.** If the new code does not open the window and
  reach the core within 30 seconds, Cockpit marks it bad and goes back to the
  previous one. The copy from the installer is always there as the last resort.
- **The app never touches its own installed files.** Downloaded code lives in
  Cockpit's data folder. The Mac signature and notarization stay valid, and the
  Windows install still needs no admin.

## When a real release is still needed

Only when the app itself changes:

- an Electron upgrade,
- a change to the native parts (`better-sqlite3`, `node-pty`),
- a change to the starter file.

The workflow notices these by itself and refuses to ship to `live`, with the
message "this change needs a release". Then `pnpm release` as today.

## What could go wrong, and the answer

| Risk | Answer |
|---|---|
| A bug that only shows later, after the window opened fine | "Go back to the previous version" in Settings › Service, then fix and push |
| A push to `main` reaches my desktop within minutes | Typecheck must pass first; work on `dev`, merge when ready |
| The core restart closes terminals and dev servers | Never automatic while something runs; the button waits for me |
| The signing key leaks | Kept only in GitHub secrets; to replace it, one real release with the new public key |
| Which version am I on? | Settings › Service shows the app version and the code's commit |

## Effort

About 2 to 3 days. Steps 1 and 2 are most of it; 3 to 5 are small once the app
can run code from a folder.
