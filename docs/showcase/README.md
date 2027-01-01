# Showcase captures

Every screen of the interface and its main dialogs (`screens/`, with `screens-overview.png` as the contact sheet), and the
source of the 30-second intro video (`video-src/`), which is made from some of these captures. The user
guide shows a few of them: `grep -r showcase/screens docs`.

Taken on 2027-01-01. The interface is described in [`docs/DESIGN.md`](../DESIGN.md) and the
[user guide](../guide/): when they disagree with a capture, the capture is out of date.

## What they show

The captures come from a running instance, not from mock-ups. `capture/scene.mjs` signs in as the three
dev personas and builds a small team's day through the public API: stacks, variables, checks, and runs
that the dev worker really plans and applies. The drift is a file really deleted after an apply.

Exceptions:

- **GitHub** (`import-*`, `settings-github*`): a GitHub App needs a real account, so the API's answers
  are made up in `capture/capture.mjs`.
- **On-demand workers**: the pool's launcher accepts the requests and starts nothing, so its run stays
  queued.
- The role ARNs, the Slack URL and the tokens are placeholders.

The dark theme is the default. `*-light` shows the light one, `phone-*` a 390-pixel-wide screen.
The pages GitHub returns to after creating or installing an App redirect at once and have no capture.

## Taking them again

On a **throwaway** dev instance: the scene deletes the stacks of the `demo` space, and `task reset`
deletes the local database.

1. Start from an empty instance, with a drift check every two minutes instead of every six hours:
   put `STACKD_DRIFT_INTERVAL_SECONDS=120` in `.env`, then `task reset` and `task dev`.
2. Run `node docs/showcase/capture/capture.mjs` from the repository root, with `uv` installed. It takes
   about seven minutes.
3. Look at every image before committing.
4. A capture added to the list shifts the numbers of the next ones: fix the names in the guide (`mkdocs build
   --strict` finds them) and in the intro video, below.

The current captures were taken with the API, the worker and the front started on the host rather than in
the compose containers. With the containers, set `SHOWCASE_LAUNCHER_URL` (below) or the on-demand launch
shows as failed.

`node docs/showcase/capture/capture.mjs graph rollout` retakes only the captures whose name contains one
of the words, on the scene already built; `--keep` retakes them all.

| Variable | Default | Use |
|---|---|---|
| `SHOWCASE_API_URL` | `http://localhost:8000` | the API |
| `SHOWCASE_FRONT_URL` | `http://localhost:5173` | the front |
| `SHOWCASE_LAUNCHER_URL` | `http://localhost:8099/launch` | the fake launcher, as the API reaches it. From a container: `http://host.docker.internal:8099/launch`, or the address of the Docker bridge on Linux |
| `SHOWCASE_WORKER_DEV` | `/stackd-dev` | the repository's `.dev` folder, as the worker sees it. With the worker started on the host: its path |
| `SHOWCASE_CHROMIUM` | Playwright's own | another Chromium binary |

## The intro video

`video-src/intro.html` names seven captures and points at places in them. After retaking them, check the
file names in `SCENES`, then look at a few moments:

```sh
node docs/showcase/video-src/render.mjs preview 6.5,11,15.5,20,23.5,27
node docs/showcase/video-src/render.mjs all 30   # 900 frames, to assemble with ffmpeg
```
