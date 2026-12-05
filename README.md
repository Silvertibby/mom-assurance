# Home Check (Mom Assurance)

Read-only PWA: one "Check home" button shows the DSC alarm state, whether the garage door is open, and a fresh Garage camera picture, plus "Watch live".
No controls. No Lorex / EyezOn software. Talks only to Home Assistant, over Tailscale.

- App lives in `app/` and is served by Home Assistant itself at `/local/mom/` (same origin, so no mixed-content or CORS problems).
- Sign-in uses Home Assistant's own login (OAuth). No token or password is stored in this repo or in any served file.
- Entity IDs are at the top of `app/app.js`.
- Install: run `install.sh` on the HA box. Dev: `dev/proxy.mjs` + `dev/shots.mjs` (needs `HA_TOKEN` in env, read-only GETs).
- Garage snapshot: uses `/api/camera_proxy` if it works, otherwise grabs a frame from the HLS stream.
