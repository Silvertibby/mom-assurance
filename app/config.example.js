// Written to config.js by install.sh. No secrets.
// Lock the app to Mom and Ben. Prefer allowedUserIds (stable).
// allowedNames is only a fallback (display names, not login usernames).
// Home Assistant does not tell the app the login username after sign-in.
window.HOMECHECK = {
  allowedUserIds: [],
  allowedNames: []
};
