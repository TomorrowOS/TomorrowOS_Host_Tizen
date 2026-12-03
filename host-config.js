// Development loads the shared runtime beside this folder.
// On a Tizen screen, an empty Runtime address uses defaultRuntimeUrl.
// cli/build.js rewrites runtimeBase to ./ inside the signed package.
window.TOMORROWOS_HOST_CONFIG = {
  id: "tizen",
  runtimeBase: "../TomorrowOS Runtime/",
  defaultRuntimeUrl: "https://tmr.sh/runtime"
};
