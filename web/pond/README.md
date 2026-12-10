# Origin — low-poly pond demo

A whole-page, low-poly water demo built with Next.js and Three.js
(the folder is `web/pond`; the on-screen label reads “origin”).

- **Click / tap** — a strong splash sends ripples out in all directions.
- **Hold and drag** — stirs a wake through the water, like dragging a
  finger across a pond: a small bow wave ahead of the pointer and
  expanding rings trailing behind it.
- **Hold still** — gentle drips keep rippling from the contact point.

Ripples are unlimited and genuinely interact: waves from different touches
meet, add together, and cancel, and a wake keeps propagating after you
release. Touch and mouse are both supported; the camera stays fixed so
touching always means touching the water.

## Run

Requires Node.js 20+.

```bash
npm install
npm run dev     # development server (http://localhost:3000)
npm run build   # production build
npm run start   # serve the production build
npm run typecheck
```

### Access from another machine

Bind to all interfaces so other devices can reach it:

```bash
npm run dev -- -H 0.0.0.0 -p 3000
```

Plain-HTTP **dev** mode does not work reliably from another machine over a
non-localhost hostname (e.g. a Tailscale MagicDNS name): Next.js blocks the
dev HMR websocket for cross-origin hostnames unless they are listed in
`allowedDevOrigins`, so the page keeps reloading and only the green CSS
placeholder background is visible. Firefox also flags every asset with
HTTPS-Only Mode exemptions.

For remote access, run the **production build** behind **Tailscale Serve**
(valid HTTPS certificate, tailnet-only). Current deployment (on
`ub-svr-dev`, the machine with this folder):

```bash
cd ~/workspace/origin-demo/web/pond
npm run build
npm run start -- -H 0.0.0.0 -p 3000   # leave running (e.g. in tmux)
sudo tailscale serve --bg --https=443 http://127.0.0.1:3000
```

Then open, from any device joined to the tailnet:

```
https://ub-svr-dev.tailb38d2.ts.net/
```

Notes:

- The Tailscale Serve config persists across restarts, but the backend
  process above must be running again after a reboot/session restart.
- Stop any previous `next start` server before rebuilding/restarting, and
  hard-refresh the browser afterwards — a stale server can serve an HTML
  shell whose chunk hashes no longer exist.
- Without Serve, `http://ub-svr-dev.tailb38d2.ts.net:3000/` also works
  against the production server; HTTPS is preferred.
- Serve is tailnet-only (not public). To disable it:
  `sudo tailscale serve --https=443 off`.
- Run this on the machine that actually has the `web/pond` folder —
  MagicDNS names are per-machine, and other tailnet nodes will not have
  the app (or anything on port 3000).

## How it works

`src/lib/waterScene.ts` contains the whole simulation and renderer:

- **Heightfield wave simulation (CPU).** A 200×200 grid over the 130×130
  water plane runs the 2D wave equation
  `h_next = 2h − h_prev + c²∇²h` at a fixed 60 Hz timestep (up to 4 catch-up
  steps per frame), with damping `0.9955` and absorbing borders so waves
  leave without reflecting. Clicks inject a strong splash; drags inject
  smaller splashes along the pointer path (distance-gated, in the animation
  loop); holding still drips periodically. Splashes use a zero-mean
  dip-with-crest kernel, so touches leave no permanent dent. When the field
  dies down to rest, stepping is skipped entirely.
- **Geometry.** Each frame the field is bilinearly sampled into the Y
  coordinates of the plane's vertices (180×180 segments desktop, 150×150 on
  small screens). The vertex shader adds gentle analytic ambient sine waves
  on top of the simulated displacement.
- **Shading.** The fragment shader derives one flat normal per facet from
  screen-space derivatives (`dFdx`/`dFdy`), giving the crisp low-poly look,
  then mixes deep/crest colours by height, a fresnel sky tint at grazing
  angles, and a warm sun glint. Distance fog blends the far edge into a
  gradient sky dome. The camera is fixed at a ~35° pitch with a subtle
  idle sway (disabled under `prefers-reduced-motion`, which also calms the
  ambient waves).
- **Performance.** Pixel ratio is capped at 2. Tune simulation feel via the
  constants at the top of `waterScene.ts` (`GRID`, `SIM_C2`,
  `SIM_DAMPING`, `CLICK_DEPTH`, `DRAG_DEPTH`, `DRAG_INJECT_SPACING`,
  `INJECT_RADIUS`).

## Layout

```
src/
  app/
    layout.tsx     # page metadata ("Origin — low-poly water")
    page.tsx       # mounts <Pond />
    globals.css    # fullscreen, no-scroll shell + overlay styles
  components/
    Pond.tsx       # canvas mount, "origin" label, fading hint
  lib/
    waterScene.ts  # heightfield sim, shaders, pointer handling, render loop
```

## Troubleshooting

- **Solid green/mint screen** — usually the dev HMR block described above
  (use the production + HTTPS setup), a WebGL context failure in the
  browser, or a stale server serving mismatched chunks after a rebuild
  (restart the server, then hard-refresh).
- **Nothing on a Tailscale hostname** — confirm the server runs on *that*
  machine and the accessing device is joined to the same tailnet.
