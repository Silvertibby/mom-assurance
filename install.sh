#!/bin/sh
# Run on the Home Assistant box (Terminal / SSH add-on).
# Copies the app into /config/www/mom and locks it to Mom plus the HA owner (Ben).
# It does not change HA config or user permissions.
set -e

REPO="https://raw.githubusercontent.com/Silvertibby/mom-assurance/main"
D=/config/www/mom
MOM_ID=""
MOM_USERNAME=""
DISPLAY_NAME=""
AUTH_FILE="${AUTH_FILE:-/config/.storage/auth}"

usage() {
  echo "Usage: install.sh [--username LOGIN] [--user-id ID] [--name DISPLAY]"
  echo "  Always includes the Home Assistant owner (Ben)."
  echo "  --username    Mom's login username. Looked up in $AUTH_FILE to find her id."
  echo "  --user-id     Mom's Home Assistant user id, if you already have it."
  echo "  --name        Display name fallback only, if the id cannot be found."
}

while [ $# -gt 0 ]; do
  case "$1" in
    --user-id) MOM_ID="${2:-}"; shift 2 ;;
    --username) MOM_USERNAME="${2:-}"; shift 2 ;;
    --name) DISPLAY_NAME="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

# Prints: id<TAB>username<TAB>name<TAB>owner(0|1)   (never tokens). Empty if unreadable.
list_users() {
  python3 - "$AUTH_FILE" <<'PY' 2>/dev/null || true
import json, sys
path = sys.argv[1]
try:
    data = json.load(open(path))["data"]
except Exception:
    sys.exit(0)
creds = {}
for c in data.get("credentials") or []:
    if c.get("auth_provider_type") != "homeassistant":
        continue
    d = c.get("data") or {}
    if "username" in d:
        creds[c.get("user_id")] = d["username"]
for u in data.get("users") or []:
    if u.get("system_generated"):
        continue
    owner = "1" if u.get("is_owner") else "0"
    print("\t".join([u.get("id") or "", creds.get(u.get("id"), ""), u.get("name") or "", owner]))
PY
}

lookup_id() {
  # $1 = username (preferred) or display name. Skips the owner so we don't pick Ben as Mom.
  # python -c keeps stdin as the pipe from list_users (a heredoc would swallow it).
  list_users | python3 -c '
import sys
q = sys.argv[1].strip().lower()
hits = []
for line in sys.stdin:
    uid, user, name, owner = (line.rstrip("\n").split("\t") + ["", "", "", "0"])[:4]
    if owner == "1":
        continue
    if user.lower() == q or name.lower() == q:
        hits.append(uid)
print(hits[0] if len(hits) == 1 else "")
sys.exit(0 if len(hits) == 1 else 1)
' "$1"
}

owner_id() {
  list_users | python3 -c '
import sys
for line in sys.stdin:
    uid, user, name, owner = (line.rstrip("\n").split("\t") + ["", "", "", "0"])[:4]
    if owner == "1" and uid:
        print(uid)
        break
'
}

mkdir -p "$D"
for f in index.html style.css app.js hls.min.js manifest-v2.webmanifest manifest-v3.webmanifest icon-180.png icon-512.png config.example.js; do
  curl -fsSL -o "$D/$f" "$REPO/app/$f"
done

OWNER_ID=$(owner_id || true)

if [ -z "$MOM_ID" ] && [ -n "$MOM_USERNAME" ]; then
  MOM_ID=$(lookup_id "$MOM_USERNAME" || true)
  if [ -z "$MOM_ID" ]; then
    echo "Could not find a non-owner user with username '$MOM_USERNAME'." >&2
    echo "Create Mom's login first (Settings → People), then re-run." >&2
    exit 1
  fi
fi

if [ -z "$MOM_ID" ] && [ -n "$DISPLAY_NAME" ]; then
  MOM_ID=$(lookup_id "$DISPLAY_NAME" || true)
fi

if [ -z "$MOM_ID" ] && [ -z "$DISPLAY_NAME" ]; then
  USERS=$(list_users)
  if [ -n "$USERS" ] && [ -t 0 ]; then
    echo "You (the owner) are already included. Who is Mom?"
    echo "$USERS" | python3 -c '
import sys
rows=[]
for line in sys.stdin:
    uid,user,name,owner=(line.rstrip("\n").split("\t")+["","","","0"])[:4]
    if owner=="1":
        continue
    rows.append(line)
open("/tmp/homecheck-users","w").writelines(rows)
for i,line in enumerate(rows,1):
    uid,user,name,owner=(line.rstrip("\n").split("\t")+["","","","0"])[:4]
    label=name or user or uid
    extra="  (login: %s)"%user if user else ""
    print("  %d) %s%s"%(i,label,extra))
'
    if [ -s /tmp/homecheck-users ]; then
      printf "Number, or Mom's user id: "
      read -r PICK
      case "$PICK" in
        [0-9]*) MOM_ID=$(python3 -c 'import sys; n=int(sys.argv[1]); rows=open("/tmp/homecheck-users").read().splitlines(); print(rows[n-1].split("\t")[0] if 1<=n<=len(rows) else "")' "$PICK") ;;
        *) MOM_ID="$PICK" ;;
      esac
    fi
    rm -f /tmp/homecheck-users
  fi
fi

# Never treat the owner as Mom
if [ -n "$MOM_ID" ] && [ -n "$OWNER_ID" ] && [ "$MOM_ID" = "$OWNER_ID" ]; then
  echo "That id is the owner (you). Leaving Mom unset." >&2
  MOM_ID=""
fi

js_str() {
  python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$1"
}

# Build the JS arrays
IDS_JS=$(OWNER_ID="$OWNER_ID" MOM_ID="$MOM_ID" python3 -c '
import json,os
ids=[]
for k in ("OWNER_ID","MOM_ID"):
    v=(os.environ.get(k) or "").strip()
    if v and v not in ids:
        ids.append(v)
print(json.dumps(ids))
')
NAMES_JS=$(python3 -c 'import json,sys; print(json.dumps([sys.argv[1]] if sys.argv[1] else []))' "$DISPLAY_NAME")

if [ -z "$MOM_ID" ]; then
  echo "Mom's user was not chosen."
  if [ -n "$OWNER_ID" ]; then
    echo "Config will include only you (the owner) for now."
    echo "After Mom's login exists, re-run:  install.sh --username her_login"
  else
    echo "Could not find the owner id either. After someone signs in, the app shows their user id."
    echo "Then re-run:  install.sh --user-id MOM_ID"
  fi
fi

cat > "$D/config.js" <<CFG
// Generated by install.sh. No secrets. Safe to serve from /local/.
// allowedUserIds: Home Assistant owner (Ben) plus Mom.
// Front door live uses the Lorex Front Entrance stream; the Frigate
// "Front Door" entity has a still image but no HA WebRTC/HLS.
window.HOMECHECK = {
  allowedUserIds: ${IDS_JS},
  allowedNames: ${NAMES_JS},
  cameras: [
    { label: "Garage", entity: "camera.192_168_50_140_7" },
    { label: "Front door", entity: "camera.front_door", stream: "camera.192_168_50_140" }
  ]
};
CFG

echo
echo "Done. Open http://ha-bt.tail9a16fb.ts.net:8123/local/mom/index.html  (Tailscale or home Wi-Fi only.)"
if [ -n "$OWNER_ID" ] && [ -n "$MOM_ID" ]; then
  echo "Allowed: you (owner) and Mom."
  echo "Optional: make Mom's login read-only so it cannot arm the alarm or open the garage:"
  echo "  HA_URL=http://127.0.0.1:8123 HA_TOKEN=... python3 tools/set-readonly.py --user-id $MOM_ID"
  echo "(Do not run this on your own account. Token comes from your HA profile → Security.)"
elif [ -n "$OWNER_ID" ]; then
  echo "Allowed so far: you (owner) only."
else
  echo "Not locked yet."
fi
