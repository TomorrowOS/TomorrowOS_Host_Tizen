// Samsung-backed device capabilities. Apps call the generic methods; this file
// is the only place those methods touch webapis.
(function (root) {
  const RT = root.TomorrowOSRuntime || (root.TomorrowOSRuntime = {});
  const SCREENSHOT_DIR = "wgt-private-tmp";
  const SCREENSHOT_FILE = `${SCREENSHOT_DIR}/ScreenCapture.jpg`;

  function webapis() {
    return root.webapis || null;
  }

  function requireFn(fn, label) {
    if (typeof fn !== "function") throw new Error(`${label} is not available on this device`);
    return fn;
  }

  function displayRect(rotationDeg) {
    const width = root.screen?.width || root.innerWidth || 1920;
    const height = root.screen?.height || root.innerHeight || 1080;
    // AVPlay rotation is the inverse of the app orientation. Portrait panels default to 270.
    const appDeg = [0, 90, 180, 270].includes(Number(rotationDeg))
      ? Number(rotationDeg)
      : (height > width ? 270 : 0);
    const inverse = (360 - appDeg) % 360;
    return {
      width: Math.max(width, height),
      height: Math.min(width, height),
      rotation: `PLAYER_DISPLAY_ROTATION_${inverse}`
    };
  }

  function readFileBase64(path) {
    return new Promise((resolve, reject) => {
      const filesystem = root.tizen?.filesystem;
      if (!filesystem?.resolve) {
        reject(new Error("Tizen filesystem API is not available"));
        return;
      }
      filesystem.resolve(path, (file) => {
        if (!file || file.isDirectory) {
          reject(new Error(`Screenshot file not found at ${path}`));
          return;
        }
        file.openStream("r", (stream) => {
          try {
            const dataBase64 = stream.readBase64(Number(file.fileSize) || 0);
            stream.close();
            resolve(dataBase64);
          } catch (err) {
            try { stream.close(); } catch { /* ignore */ }
            reject(err);
          }
        }, (err) => reject(new Error(err?.message || "Failed to open screenshot file")), "UTF-8");
      }, (err) => reject(new Error(err?.message || `Failed to resolve ${path}`)), "r");
    });
  }

  async function readFileBase64WithRetry(path) {
    let lastError = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        return await readFileBase64(path);
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
    }
    throw lastError || new Error("Failed to read screenshot file");
  }

  async function captureDeviceScreen() {
    const captureScreen = requireFn(webapis()?.systemcontrol?.captureScreen, "Screenshot");
    try {
      captureScreen(SCREENSHOT_DIR);
    } catch (err) {
      throw new Error(err?.message || "Screenshot failed");
    }
    const dataBase64 = await readFileBase64WithRetry(SCREENSHOT_FILE);
    if (!dataBase64) throw new Error("Screenshot returned an empty file");
    return {
      mimeType: "image/jpeg",
      dataBase64,
      capturedAt: new Date().toISOString()
    };
  }

  function setDevicePanelMute(muted) {
    if (typeof muted !== "boolean") throw new Error("muted must be true or false");
    const setPanelMute = requireFn(webapis()?.systemcontrol?.setPanelMute, "Panel mute");
    setPanelMute(muted ? "ON" : "OFF");
    return { muted };
  }

  const POWER_SCHEDULE_KEY = "tomorrowos.runtime.powerSchedule";
  let powerTimer = null;

  function minutesOfDay(value) {
    const match = /^(\d{2}):(\d{2})$/.exec(typeof value === "string" ? value : "");
    if (!match) return null;
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) return null;
    return hours * 60 + minutes;
  }

  function screenShouldBeOn(schedule, now) {
    const on = minutesOfDay(schedule.turnOnAt);
    const off = minutesOfDay(schedule.turnOffAt);
    const current = now.getHours() * 60 + now.getMinutes();
    if (on < off) return current >= on && current < off;
    return current >= on || current < off;
  }

  function readPowerSchedule() {
    try {
      const parsed = JSON.parse(root.localStorage.getItem(POWER_SCHEDULE_KEY) || "null");
      if (!parsed?.turnOnAt || !parsed?.turnOffAt) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function applyPowerSchedule(reason) {
    const schedule = readPowerSchedule();
    if (!schedule) {
      setDevicePanelMute(false);
      return { onOffTimer: null, muted: false, reason };
    }
    const muted = !screenShouldBeOn(schedule, new Date());
    setDevicePanelMute(muted);
    return { onOffTimer: schedule, muted, reason };
  }

  function setDevicePowerSchedule(args) {
    const clear = !args || args.clear === true || (!args.turnOnAt && !args.turnOffAt);
    if (powerTimer) clearInterval(powerTimer);
    powerTimer = null;
    if (clear) {
      root.localStorage.removeItem(POWER_SCHEDULE_KEY);
      return applyPowerSchedule("clear");
    }
    if (minutesOfDay(args.turnOnAt) == null || minutesOfDay(args.turnOffAt) == null) {
      throw new Error("Power schedule requires turnOnAt and turnOffAt as HH:mm");
    }
    if (args.turnOnAt === args.turnOffAt) {
      throw new Error("Power schedule on and off times must be different");
    }
    const schedule = { turnOnAt: args.turnOnAt, turnOffAt: args.turnOffAt };
    root.localStorage.setItem(POWER_SCHEDULE_KEY, JSON.stringify(schedule));
    const applied = applyPowerSchedule("set");
    powerTimer = setInterval(() => {
      try { applyPowerSchedule("tick"); } catch { /* device API can disappear */ }
    }, 30000);
    return applied;
  }

  // The panel stays muted across a reboot, so the shell re-applies the saved
  // schedule (or unmutes) before any application starts.
  function restoreDevicePowerSchedule() {
    if (typeof webapis()?.systemcontrol?.setPanelMute !== "function") return null;
    const schedule = readPowerSchedule();
    try {
      return schedule ? setDevicePowerSchedule(schedule) : applyPowerSchedule("restore");
    } catch {
      return null;
    }
  }

  function rebootDevice() {
    const systemcontrol = webapis()?.systemcontrol;
    requireFn(systemcontrol?.rebootDevice, "Reboot").call(systemcontrol);
    return { ok: true };
  }

  // Starts a Samsung firmware update. The device downloads `url` itself, so the
  // file must be reachable from the screen. Progress arrives through the
  // systemcontrol listener; the call returns as soon as the update is started.
  function updateDeviceFirmware(args, onProgress) {
    const systemcontrol = webapis()?.systemcontrol;
    const update = requireFn(systemcontrol?.updateFirmware, "Firmware update");
    const input = args && typeof args === "object" ? args : {};
    const softwareId = String(input.softwareId ?? "0");
    const fileName = String(input.fileName || "").trim();
    const version = String(input.version || "").trim();
    const url = String(input.url || "").trim();
    const totalBytes = Number(input.totalBytes);
    if (!fileName) throw new Error("Firmware update needs fileName");
    if (!version) throw new Error("Firmware update needs version");
    if (!/^https?:\/\//i.test(url)) throw new Error("Firmware update needs an http(s) url");
    if (!Number.isFinite(totalBytes) || totalBytes <= 0) throw new Error("Firmware update needs totalBytes");

    if (typeof systemcontrol.setUpdateFirmwareListener === "function") {
      systemcontrol.setUpdateFirmwareListener((progress) => {
        try { if (typeof onProgress === "function") onProgress(progress); } catch { /* progress is best effort */ }
      });
    }
    update.call(systemcontrol, softwareId, fileName, version, url, totalBytes);
    return { started: true, softwareId, fileName, version, totalBytes };
  }

  const playbackListeners = new Set();
  const dual = { players: [null, null], active: 0, enabled: false };

  function emitPlayback(data) {
    playbackListeners.forEach((listener) => {
      try { listener(data); } catch { /* listeners belong to the shell */ }
    });
  }

  function avplayStore() {
    const store = webapis()?.avplaystore;
    return typeof store?.getPlayer === "function" ? store : null;
  }

  function ensurePlayerObject() {
    const doc = root.document;
    if (!doc?.body) return;
    let obj = doc.getElementById("avPlayerObject");
    if (!obj) {
      obj = doc.createElement("object");
      obj.id = "avPlayerObject";
      obj.type = "application/avplayer";
      obj.style.position = "fixed";
      obj.style.inset = "0";
      obj.style.width = "100%";
      obj.style.height = "100%";
      obj.style.background = "transparent";
      doc.body.insertBefore(obj, doc.body.firstChild);
    }
    obj.style.display = "block";
  }

  function hidePlayerObject() {
    const obj = root.document?.getElementById("avPlayerObject");
    if (obj) obj.style.display = "none";
  }

  function setVideoLayerVisible(visible) {
    root.document?.documentElement?.classList?.toggle("tomorrowos-video-active", visible);
  }

  function applyPlayerDisplay(player, rotationDeg) {
    const rect = displayRect(rotationDeg);
    try { player.setDisplayRect(0, 0, rect.width, rect.height); } catch { /* ignore */ }
    try { player.setDisplayRotation(rect.rotation); } catch { /* ignore */ }
    try { player.setDisplayMethod("PLAYER_DISPLAY_MODE_FULL_SCREEN"); } catch { /* ignore */ }
  }

  function playbackState() {
    const avplay = webapis()?.avplay;
    if (!avplay || typeof avplay.getState !== "function") {
      return { available: false, state: "NONE" };
    }
    try {
      return { available: true, state: avplay.getState() || "NONE" };
    } catch {
      return { available: true, state: "NONE" };
    }
  }

  function stopPlayer(player) {
    if (!player) return;
    try { player.setVideoStillMode("false"); } catch { /* ignore */ }
    try { player.stop(); } catch { /* already stopped */ }
    try { player.close(); } catch { /* already closed */ }
  }

  function stopDeviceVideo() {
    if (dual.enabled || dual.players[0] || dual.players[1]) {
      stopPlayer(dual.players[0]);
      stopPlayer(dual.players[1]);
      dual.enabled = false;
    }
    stopPlayer(webapis()?.avplay);
    hidePlayerObject();
    setVideoLayerVisible(false);
    return { ok: true, state: "NONE" };
  }

  // AVPlay only accepts open() from NONE or IDLE. A player left in any other
  // state by an earlier clip is stopped first.
  function ensureIdleForOpen(player) {
    try {
      const state = typeof player.getState === "function" ? player.getState() : null;
      if (state && state !== "NONE" && state !== "IDLE") player.stop();
    } catch { /* ignore */ }
  }

  function startPlayer(player, url, seekMs, rotationDeg) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let playStarted = false;
      let firstFrameTimer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (firstFrameTimer) {
          clearTimeout(firstFrameTimer);
          firstFrameTimer = null;
        }
        fn(value);
      };
      const timer = setTimeout(() => {
        stopPlayer(player);
        finish(reject, new Error("Video playback timed out"));
      }, 15000);
      try {
        ensureIdleForOpen(player);
        player.open(url);
        applyPlayerDisplay(player, rotationDeg);
        player.setListener({
          oncurrentplaytime: (currentTime) => {
            if (!playStarted || settled) return;
            if (Number(currentTime) > 0) {
              finish(resolve, { ok: true, state: "PLAYING", url });
            }
          },
          onstreamcompleted: () => {
            if (!settled) finish(resolve, { ok: true, state: "PLAYING", url });
            emitPlayback({ type: "ended", url });
          },
          onerror: (err) => {
            stopPlayer(player);
            emitPlayback({ type: "error", url, message: String(err || "Video playback failed") });
            finish(reject, new Error(err || "Video playback failed"));
          }
        });
        const onPrepared = () => {
          try {
            if (seekMs > 0) {
              try { player.seekTo(seekMs); } catch { /* ignore */ }
            }
            // Release the still frame held for the previous clip, so the new
            // clip is the one drawn on the shared video plane.
            try { player.setVideoStillMode("false"); } catch { /* ignore */ }
            playStarted = true;
            player.play();
            // Wait for AVPlay to actually advance (first frame on the video
            // plane) before resolving so the app does not hide an image layer
            // too early and expose a black video plane. Fallback after 500ms.
            firstFrameTimer = setTimeout(() => {
              finish(resolve, { ok: true, state: "PLAYING", url });
            }, 500);
          } catch (err) {
            stopPlayer(player);
            finish(reject, err);
          }
        };
        if (typeof player.prepareAsync === "function") {
          player.prepareAsync(onPrepared, (err) => {
            stopPlayer(player);
            finish(reject, new Error(err?.message || err || "Video playback failed"));
          });
        } else {
          player.prepare();
          onPrepared();
        }
      } catch (err) {
        stopPlayer(player);
        finish(reject, err);
      }
    });
  }

  function playDeviceVideo(args) {
    const url = typeof args?.url === "string" ? args.url.trim() : "";
    if (!/^https?:\/\//i.test(url) && !/^file:/i.test(url)) {
      throw new Error("Video URL must be an http(s) or file URL");
    }
    const seekMs = Math.max(0, Number(args.seekMs) || 0);
    const rotationDeg = args.rotationDeg;
    const store = avplayStore();
    if (!store && !webapis()?.avplay?.open) {
      throw new Error("Video playback is not available on this device");
    }
    ensurePlayerObject();
    setVideoLayerVisible(true);
    if (store) {
      if (!dual.players[0]) dual.players[0] = store.getPlayer();
      if (!dual.players[1]) dual.players[1] = store.getPlayer();
      const next = dual.enabled ? 1 - dual.active : 0;
      const previous = dual.enabled ? dual.players[dual.active] : null;
      if (previous && previous !== dual.players[next]) {
        // Hold the last frame of the previous clip and stop it before the next
        // clip opens, so the two players do not compete for the decoder and
        // the shared video plane. It is stopped, not closed, so it can be reused.
        try { previous.setListener({ onstreamcompleted: () => {}, onerror: () => {} }); } catch { /* ignore */ }
        try { previous.setVideoStillMode("true"); } catch { /* keep the last frame if supported */ }
        try { previous.stop(); } catch { /* already stopped */ }
      }
      return startPlayer(dual.players[next], url, seekMs, rotationDeg).then((result) => {
        dual.active = next;
        dual.enabled = true;
        return result;
      });
    }
    const current = webapis().avplay;
    try { current.setVideoStillMode("true"); } catch { /* single player may not hold a frame */ }
    stopPlayer(current);
    return startPlayer(current, url, seekMs, rotationDeg);
  }

  function deviceCapabilities() {
    const api = webapis();
    const tizen = root.tizen;
    return {
      platform: api ? "tizen" : "browser",
      reboot: typeof api?.systemcontrol?.rebootDevice === "function",
      captureScreen: typeof api?.systemcontrol?.captureScreen === "function",
      panelMute: typeof api?.systemcontrol?.setPanelMute === "function",
      firmwareUpdate: typeof api?.systemcontrol?.updateFirmware === "function",
      playback: !!(avplayStore() || typeof api?.avplay?.open === "function"),
      download: !!(tizen?.download?.start && tizen?.DownloadRequest),
      files: typeof tizen?.filesystem?.resolve === "function",
      archive: typeof tizen?.archive?.open === "function",
      remoteKeys: typeof tizen?.tvinputdevice?.registerKey === "function"
    };
  }

  RT.deviceCapabilities = deviceCapabilities;
  RT.captureDeviceScreen = captureDeviceScreen;
  RT.setDevicePanelMute = setDevicePanelMute;
  RT.setDevicePowerSchedule = setDevicePowerSchedule;
  RT.restoreDevicePowerSchedule = restoreDevicePowerSchedule;
  RT.rebootDevice = rebootDevice;
  RT.updateDeviceFirmware = updateDeviceFirmware;
  RT.playDeviceVideo = playDeviceVideo;
  RT.stopDeviceVideo = stopDeviceVideo;
  RT.playbackState = playbackState;
  RT.addPlaybackListener = (listener) => playbackListeners.add(listener);
})(typeof globalThis !== "undefined" ? globalThis : this);
