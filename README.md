# origin-demo

Small demos and experiments. Currently:

## Pond demo — `web/pond`

A whole-page, low-poly water simulation (labelled “origin”) built with
Next.js and Three.js. Click or tap to send ripples across the water; hold
and drag to stir a wake. Ripples are driven by a real heightfield wave
simulation, so they propagate, overlap, and interfere like real water.

Quick start:

```bash
cd web/pond
npm install
npm run dev   # http://localhost:3000
```

On the tailnet it is served over HTTPS at
https://ub-svr-dev.tailb38d2.ts.net/ (when the backend is running).

Full documentation — running locally and remotely (including the
Tailscale Serve HTTPS setup), how the simulation and shading work, and
troubleshooting — is in [`web/pond/README.md`](web/pond/README.md).
