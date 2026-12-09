// Written to config.js by install.sh. No secrets.
// Lock the app to Mom and Ben. Prefer allowedUserIds (stable).
// allowedNames is only a fallback (display names, not login usernames).
// cameras: snapshot entity, optional stream entity (used when the snapshot
// camera does not expose HA WebRTC/HLS). A single "camera" string still works.
// frigateInstance: optional, Frigate integration instance id for the Events tab (default "frigate").
window.HOMECHECK = {
  allowedUserIds: [],
  allowedNames: [],
  cameras: [
    { label: "Garage", entity: "camera.192_168_50_140_7" },
    { label: "Front door", entity: "camera.front_door", stream: "camera.192_168_50_140" }
  ]
};
