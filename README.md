# Home Check (Mom Assurance)

Read-only PWA: one "Check home" button shows the DSC alarm state, whether the garage door is open, and a fresh Garage camera picture, plus "Watch live".
No controls. No Lorex / EyezOn software. Talks only to Home Assistant, over Tailscale.

## Hosting

The app lives in `app/` and is served by Home Assistant at `/local/mom/` (same origin, so no mixed-content or CORS problems).

- Sign-in uses Home Assistant's own login (OAuth). No token or password is stored in this repo or in any served file.
- After sign-in, the app asks HA who the user is (`auth/current_user`) and only continues if that user is the one locked in `config.js`. Anyone else sees "This app is just for Mom" and the app does not fetch alarm, garage, or camera data.
- `config.js` is written on the HA box by `install.sh`. It is not in the repo. It holds a user id (and optionally a display name), not a token.
- Entity IDs are at the top of `app/app.js`.
- Garage snapshot: uses `/api/camera_proxy` if it works, otherwise grabs a frame from the HLS stream.

URL: `http://ha-bt.tail9a16fb.ts.net:8123/local/mom/`

## Install

On the HA box (Terminal / SSH add-on), after Mom's login exists:

```
curl -fsSL https://raw.githubusercontent.com/Silvertibby/mom-assurance/main/install.sh | sh
```

The script lists HA users (names and ids only) and asks who may use the app. Or pass them in:

```
curl -fsSL https://raw.githubusercontent.com/Silvertibby/mom-assurance/main/install.sh | sh -s -- --username mom
# or, after a first sign-in shows the id:
curl -fsSL https://raw.githubusercontent.com/Silvertibby/mom-assurance/main/install.sh | sh -s -- --user-id THE_ID
```

Then make that user read-only (recommended). HA has no UI for this. From a computer that can reach HA, with a long-lived token from your profile → Security:

```
HA_URL=http://127.0.0.1:8123 HA_TOKEN=... python3 tools/set-readonly.py --username mom
```

This uses HA's built-in `system-read-only` group. It stops that login from arming, disarming, or opening the garage, from this app, the HA UI, or the API. It does not hide other entities from them.

Dev: `dev/proxy.mjs` + `dev/shots.mjs` (needs `HA_TOKEN` in env, read-only GETs).

## What is actually enforced

- **App allow-list:** client-side. It stops this PWA from loading data for anyone but Mom. It does not stop a signed-in user from opening the HA UI or calling the API some other way.
- **Read-only group:** server-side, for Mom's login only. She can still *see* every entity. HA has no official per-entity permissions. Custom policies would mean editing `.storage/auth`, which this project will not do.
- **`/local/` files:** publicly readable if you can reach port 8123 and know the path. There are no secrets in them. Directory listing is off.
- **"Can only log in from the local network":** do not turn this on for Mom. Tailscale addresses are not treated as local, so she would be locked out when she is away. (The existing Kitchen user can keep it.)
- **A read-only proxy** (token stays on the server, only three entities exposed) would close the "she can see everything" gap, but it needs a long-running add-on on HA OS and a second login. Not built; the read-only group plus Tailscale sharing is the practical lock-down.

## Tailscale

Prefer giving Mom her own free Tailscale account and sharing only the `ha-bt` machine with her. Sharing is available on the Personal (free) plan and does not use up a tailnet seat. Then tighten the ACL so shared users can only reach port 8123. Exact steps are in the setup notes sent with this change.
