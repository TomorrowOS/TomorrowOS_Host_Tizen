// Tizen implementation of the shared TomorrowOS host interface.
// The runtime calls these methods and never calls webapis itself.
(function (root) {
  const RT = root.TomorrowOSRuntime || (root.TomorrowOSRuntime = {});
  const playbackListeners = new Set();
  const keyListeners = new Set();
  let playbackAttached = false;
  let keysAttached = false;

  function callEach(listeners, data) {
    listeners.forEach((listener) => {
      try { listener(data); } catch { /* listeners belong to the runtime */ }
    });
  }

  function getInfo() {
    let uptimeSec = null;
    try {
      const value = Number(root.tizen?.systeminfo?.getDeviceUptime?.());
      if (Number.isFinite(value) && value >= 0) uptimeSec = value;
    } catch (err) {
      console.warn("[TomorrowOS] Failed to read uptimeSec:", err?.message || err);
    }
    let deviceId = null;
    let model = null;
    let realModel = null;
    let firmware = null;
    let serialNumber = null;
    let orientation = "landscape";
    try {
      deviceId = root.webapis?.productinfo?.getDuid?.() || null;
    } catch (err) {
      console.warn("[TomorrowOS] Failed to read deviceId:", err?.message || err);
    }
    try {
      model = root.webapis?.productinfo?.getModel?.() || null;
    } catch (err) {
      console.warn("[TomorrowOS] Failed to read model:", err?.message || err);
    }
    // Full factory model (e.g. LH50QMCE...). Kept separate so the pairing name stays the short model.
    try {
      realModel = root.webapis?.productinfo?.getRealModel?.() || null;
    } catch (err) {
      console.warn("[TomorrowOS] Failed to read realModel:", err?.message || err);
    }
    try {
      firmware = root.webapis?.productinfo?.getFirmware?.() || null;
    } catch (err) {
      console.warn("[TomorrowOS] Failed to read firmware:", err?.message || err);
    }
    try {
      serialNumber = root.webapis?.systemcontrol?.getSerialNumber?.() || null;
    } catch (err) {
      console.warn("[TomorrowOS] Failed to read serialNumber:", err?.message || err);
    }
    try {
      const saved = root.localStorage?.getItem?.("tomorrowos.orientation");
      if (saved === "landscape" || saved === "portrait-right" || saved === "portrait-left") {
        orientation = saved;
      }
    } catch (err) {
      console.warn("[TomorrowOS] Failed to read orientation from localStorage:", err?.message || err);
    }
    return {
      uptimeSec,
      deviceId,
      model,
      realModel,
      firmware,
      serialNumber,
      orientation,
      platform: "tizen",
      system: "Tizen"
    };
  }

  root.TomorrowOSHost = {
    id: "tizen",
    getInfo,
    getCapabilities() { return RT.deviceCapabilities(); },
    reboot() { return RT.rebootDevice(); },
    updateFirmware(args, onProgress) { return RT.updateDeviceFirmware(args, onProgress); },
    captureScreen() { return RT.captureDeviceScreen(); },
    setPanelMute(muted) { return RT.setDevicePanelMute(muted); },
    setPowerSchedule(schedule) { return RT.setDevicePowerSchedule(schedule); },
    restorePowerSchedule() { return RT.restoreDevicePowerSchedule(); },
    play(args) { return RT.playDeviceVideo(args); },
    stop() { return RT.stopDeviceVideo(); },
    getPlaybackState() { return RT.playbackState(); },
    onPlayback(listener) {
      playbackListeners.add(listener);
      if (!playbackAttached) {
        playbackAttached = true;
        RT.addPlaybackListener((data) => callEach(playbackListeners, data));
      }
      return () => playbackListeners.delete(listener);
    },
    downloadFile(args, onProgress) { return RT.downloadGuestFile(args, onProgress); },
    cancelDownload() { return RT.cancelGuestDownload(); },
    statFile(args) { return RT.statGuestFile(args); },
    extractArchive(args) { return RT.extractGuestArchive(args); },
    readFile(args) { return RT.readGuestFile(args); },
    writeFile(args) { return RT.writeGuestFile(args); },
    removeFile(args) { return RT.removeGuestFile(args); },
    onRemoteKey(listener) {
      keyListeners.add(listener);
      if (!keysAttached) {
        keysAttached = true;
        RT.registerGuestInput((data) => callEach(keyListeners, data));
      }
      return () => keyListeners.delete(listener);
    },
    createAppPlatform() { return RT.createTizenPlatform(); },
    builtinFiles: RT.builtinFiles,
    openBuiltin() { root.location.replace("builtin/index.html"); }
  };
})(window);
