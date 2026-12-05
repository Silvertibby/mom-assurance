// Written to config.js by install.sh. No secrets.
// Lock the app to one Home Assistant user. Prefer allowedUserId (stable).
// allowedName is only a fallback (display name, not the login username).
// Home Assistant does not tell the app the login username after sign-in.
window.HOMECHECK = {
  allowedUserId: "",
  allowedName: ""
};
