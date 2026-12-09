# Home Check (Mom Assurance)

Read-only PWA: one "Check home" button shows the DSC alarm state, whether the garage door is open, and fresh pictures of the Garage and Front door cameras, plus "Watch live" on each (WebRTC, with HLS if WebRTC is not available).
No controls. No Lorex / EyezOn software.

**Events tab** (bottom bar, 👀): the last 3 days of Frigate detections (person, bird, cat, dog, ...), newest first, as big snapshot tiles with the camera and time (America/Vancouver). Nearby detections of the same thing on the same camera are grouped (×3). Tap a tile to play its clip, or see the snapshot if there is no clip; swipe or use the arrows for older/newer. It uses the signed-in user's own HA login: the websocket command `frigate/events/get` for the list and `/api/frigate/notifications/<id>/{snapshot.jpg,thumbnail.jpg,clip.mp4}` for pictures and clips, all read-only and available to non-admin users. The Frigate instance id defaults to `frigate`; override with `frigateInstance` in `config.js` if it ever changes.

The app is served by Home Assistant at `/local/mom/`, so it is only reachable the same way HA is: over Tailscale or the home LAN, not from the public internet. Sign-in uses HA's own login (OAuth). No token or password is stored in this repo or in any served file.

URL: `http://ha-bt.tail9a16fb.ts.net:8123/local/mom/index.html`

## Install

1. Create Mom's login, if it does not exist yet: Settings → People → Add person, allow login, Administrator off, "Local access only" off.
2. On the HA box (Terminal / SSH add-on), after that login exists:

```
curl -fsSL https://raw.githubusercontent.com/Silvertibby/mom-assurance/main/install.sh | sh -s -- --username MOM_LOGIN
```

The script always includes the Home Assistant owner (Ben) and adds Mom. Or run `install.sh` with a terminal (not piped) and pick Mom from the list.

3. On a phone with Tailscale on (or on home Wi-Fi), open the URL above, sign in as Mom or Ben, then (on an iPhone) Share → Add to Home Screen. Anyone else who signs in sees "This app is just for Mom and Ben" and the app fetches no data.

`config.js` is written on the HA box only. It holds user ids and the camera list, not a token. Default cameras: Garage (`camera.192_168_50_140_7`) and Front door (`camera.front_door`, live stream from the Lorex Front Entrance channel `camera.192_168_50_140` because the Frigate entity has no HA WebRTC/HLS). A single `camera` string in config still works. Snapshot: `/api/camera_proxy` if it works, otherwise a frame from the live stream.

## Optional lockdown

These are extra. The app already only talks to HA, and HA is not set up with Nabu Casa remote UI or a public URL.

**Make Mom's login read-only** (not Ben's). HA has no UI for this. From a computer that can reach HA, with a long-lived token from your profile → Security:

```
HA_URL=http://127.0.0.1:8123 HA_TOKEN=... python3 tools/set-readonly.py --username MOM_LOGIN
```

This uses HA's built-in `system-read-only` group. It stops Mom's login from arming, disarming, or opening the garage, from this app, the HA UI, or the API. It does not hide other entities. The script refuses to change the owner account.

**Tailscale sharing** is for if Mom uses her own Tailscale account instead of joining your tailnet. Share only the `ha-bt` machine with her (Personal plan, does not use a seat). If you tighten access controls, members (your own devices) should keep full access; only shared users should be limited to port 8123:

```
"grants": [
  { "src": ["autogroup:member"], "dst": ["*"], "ip": ["*"] },
  { "src": ["autogroup:shared"], "dst": ["ha-bt"], "ip": ["8123"] }
]
```

Do not turn on "Can only log in from the local network" for Mom; Tailscale addresses are not treated as local, so she would be locked out when she is away.

## What is actually enforced

- **Reachability:** this app is a `/local/` page on HA. It is reachable wherever HA port 8123 is reachable. Keep HA off the public internet (Tailscale or LAN only).
- **App allow-list:** client-side. This PWA only loads data for Mom and Ben. It does not stop a signed-in user from opening the HA UI or calling the API some other way.
- **Read-only group (optional):** server-side, for Mom's login only. She can still *see* every entity. HA has no official per-entity permissions.
- **`/local/` files:** unauthenticated if you can reach port 8123 and know the path. There are no secrets in them. Directory listing is off.

Cache: HA serves `/local/` files with a 31-day cache. When you change the app, bump the `?v=` on `style.css` / `app.js` and the `app-version` meta in `index.html` (the app also asks the server for a fresh `index.html` on launch and reloads once if the version differs).

Dev: `dev/proxy.mjs` + `dev/shots.mjs` + `dev/shots-events.mjs` (needs `HA_TOKEN` in env, read-only GETs).
