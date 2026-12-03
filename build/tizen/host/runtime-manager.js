// Chooses, downloads, and updates the shared runtime before any runtime script runs.
(function (root) {
  const SOURCE_KEY = "tomorrowos.runtimeSource";
  const INSTALL_KEY = "tomorrowos.runtimeInstall";
  const OPEN_SETUP_KEY = "tomorrowos.openRuntimeSetup";
  const DEFAULT_RUNTIME_URL = "https://tmr.sh/runtime";
  const FILES = [
    "runtime-config.js",
    "runtime/version.js",
    "runtime/manifest.js",
    "runtime/state.js",
    "runtime/zip-extract.js",
    "runtime/update-manager.js",
    "runtime/pairing-session.js",
    "runtime/cms-commands.js",
    "runtime/platform-bridge.js",
    "runtime/source-setup.js",
    "runtime/bootstrap.js"
  ];

  const RT = root.TomorrowOSRuntime || {};
  let busy = false;
  let keyboardOpen = false;
  let mode = "letters";
  let row = 0;
  let col = 0;

  const LAYOUTS = {
    letters: [
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
      ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"],
      ["a", "s", "d", "f", "g", "h", "j", "k", "l", "-"],
      ["z", "x", "c", "v", "b", "n", "m", ".", "/", ":"],
      [
        { label: "#+=", action: "togglemode", wide: 2 },
        { label: "SPACE", insert: " ", wide: 3 },
        { label: "DEL", action: "backspace" },
        { label: "CLR", action: "clear" },
        { label: "DONE", action: "done", wide: 3 }
      ]
    ],
    symbols: [
      ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"],
      ["!", "@", "#", "$", "%", "^", "&", "*", "(", ")"],
      [":", "/", "_", "?", "=", "+", ";", ".", "-", "~"],
      ["{", "}", "[", "]", "<", ">", "|", "\\", ",", "?"],
      [
        { label: "ABC", action: "togglemode", wide: 2 },
        { label: "SPACE", insert: " ", wide: 3 },
        { label: "DEL", action: "backspace" },
        { label: "CLR", action: "clear" },
        { label: "DONE", action: "done", wide: 3 }
      ]
    ]
  };

  function config() {
    return root.TOMORROWOS_HOST_CONFIG || {};
  }

  function defaultRuntimeUrl() {
    return String(config().defaultRuntimeUrl || DEFAULT_RUNTIME_URL).trim() || DEFAULT_RUNTIME_URL;
  }

  function readJson(key) {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || "null");
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeJson(key, value) {
    localStorage.setItem(key, JSON.stringify(value));
  }

  function readSource() {
    const parsed = readJson(SOURCE_KEY);
    return {
      decided: parsed?.decided === true,
      sourceUrl: typeof parsed?.sourceUrl === "string" ? parsed.sourceUrl.trim() : ""
    };
  }

  function writeSource(sourceUrl) {
    const next = { decided: true, sourceUrl: String(sourceUrl || "").trim() };
    writeJson(SOURCE_KEY, next);
    return next;
  }

  function readInstall() {
    const parsed = readJson(INSTALL_KEY);
    if (!parsed || typeof parsed.rootUrl !== "string" || typeof parsed.bootstrapPath !== "string") return null;
    return parsed;
  }

  function writeInstall(record) {
    writeJson(INSTALL_KEY, record);
  }

  function parseSemver(value) {
    const match = String(value || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)\.(\d+)$/);
    if (!match) return null;
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  }

  function isNewerVersion(remoteVersion, localVersion) {
    const remote = String(remoteVersion || "").trim();
    const local = String(localVersion || "").trim();
    if (!remote) return false;
    if (!local) return true;
    if (remote === local) return false;
    const remoteSemver = parseSemver(remote);
    const localSemver = parseSemver(local);
    if (remoteSemver && localSemver) {
      for (let i = 0; i < 3; i += 1) {
        if (remoteSemver[i] !== localSemver[i]) return remoteSemver[i] > localSemver[i];
      }
      return false;
    }
    return true;
  }

  function resolveManifestUrl(raw) {
    const value = String(raw || "").trim();
    if (!value) return null;
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (/\.json$/i.test(url.pathname)) return url.href;
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return new URL("manifest.json", url).href;
  }

  function uncachedUrl(url) {
    const next = new URL(url);
    next.searchParams.set("tomorrowos", String(Date.now()));
    return next.href;
  }

  function normalizeManifest(data, manifestUrl) {
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Runtime manifest must be a JSON object");
    }
    const version = String(data.version || "").trim();
    const packageValue = String(data.packageUrl || "").trim();
    if (!version || version.length > 64 || /[\\/\s]/.test(version)) {
      throw new Error("Runtime manifest version is missing or invalid");
    }
    if (!packageValue) throw new Error("Runtime manifest packageUrl is missing");
    let packageUrl;
    try { packageUrl = new URL(packageValue, manifestUrl).href; } catch {
      throw new Error("Runtime manifest packageUrl is not a valid URL");
    }
    if (!/^https?:/i.test(packageUrl)) throw new Error("Runtime manifest packageUrl must be an http(s) URL");
    if (!/\.(zip|wgt)(\?|#|$)/i.test(packageUrl)) {
      throw new Error("Runtime manifest packageUrl must point to a .zip or .wgt package");
    }
    return {
      appId: String(data.appId || "runtime").trim() || "runtime",
      version,
      packageUrl,
      manifestUrl
    };
  }

  function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fetchManifestOnce(sourceUrl, timeoutMs) {
    const manifestUrl = resolveManifestUrl(sourceUrl);
    if (!manifestUrl) throw new Error("Runtime address must be an http(s) URL");
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = setTimeout(() => {
      try { controller?.abort(); } catch { /* ignore */ }
    }, timeoutMs);
    try {
      const response = await fetch(uncachedUrl(manifestUrl), {
        cache: "no-store",
        headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
        signal: controller ? controller.signal : undefined
      });
      if (!response || !response.ok) {
        throw new Error(`Runtime manifest request failed (${response ? response.status : "no response"})`);
      }
      let data;
      try { data = await response.json(); } catch {
        throw new Error("Runtime manifest response was not valid JSON");
      }
      return normalizeManifest(data, manifestUrl);
    } catch (err) {
      if (err && (err.name === "AbortError" || /abort/i.test(String(err.message || "")))) {
        throw new Error("Runtime manifest request timed out");
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  const BACKGROUND_WINDOW_MS = 60000;
  const BACKGROUND_PAUSE_MS = 5000;
  const INSTALLED_MANIFEST_TIMEOUT_MS = 8000;
  const FIRST_MANIFEST_TIMEOUT_MS = 15000;

  function installRecord(sourceUrl, record, retireRoot) {
    return {
      sourceUrl,
      version: record.version,
      rootPath: record.rootPath,
      bootstrapPath: record.bootstrapPath,
      rootUrl: record.rootUrl,
      retireRoot: retireRoot && retireRoot !== record.rootPath ? retireRoot : ""
    };
  }

  async function retireStaleRuntime(installed) {
    const stale = installed?.retireRoot;
    if (!stale || stale === installed.rootPath || typeof RT.removeRuntimeTree !== "function") return installed;
    try {
      await RT.removeRuntimeTree(stale);
    } catch {
      return installed;
    }
    const next = { ...installed, retireRoot: "" };
    writeInstall(next);
    return next;
  }

  function startInstalledRuntime(installed, sourceUrl) {
    showStatus("Starting the installed runtime…", `${sourceUrl} · ${installed.version || ""}`.trim());
    loadScripts(installed.rootUrl);
  }

  // The first request often fails before the network is up. Keep trying after
  // the installed runtime is already on screen, and leave a newer package for
  // the next launch so this one is not interrupted.
  async function backgroundRuntimeUpdate(sourceUrl, installed) {
    const deadline = Date.now() + BACKGROUND_WINDOW_MS;
    while (Date.now() < deadline) {
      await wait(BACKGROUND_PAUSE_MS);
      let manifest = null;
      try {
        manifest = await fetchManifestOnce(sourceUrl, INSTALLED_MANIFEST_TIMEOUT_MS);
      } catch {
        continue;
      }
      if (!isNewerVersion(manifest.version, installed.version)) return;
      try {
        const record = await RT.installRuntimePackage(manifest, function () {}, null);
        writeInstall(installRecord(sourceUrl, record, installed.rootPath));
        return;
      } catch (err) {
        console.warn("[TomorrowOS][host] background runtime update failed:", err?.message || err);
      }
    }
  }

  function setStatus(message, detail) {
    const title = document.getElementById("runtimeStatusTitle");
    const body = document.getElementById("runtimeStatusMessage");
    const extra = document.getElementById("runtimeStatusDetail");
    if (title) title.textContent = "TomorrowOS";
    if (body) body.textContent = message || "";
    if (extra) extra.textContent = detail || "";
  }

  function showStatus(message, detail) {
    document.documentElement.dataset.runtime = "status";
    setStatus(message, detail);
  }

  function canDownloadRuntime() {
    const api = root.tizen;
    return !!(api?.filesystem?.resolve && api?.download?.start && api?.archive?.open && typeof RT.installRuntimePackage === "function");
  }

  function unbindHostSetup() {
    const save = saveBtn();
    if (save) {
      save.removeEventListener("click", onSaveClick);
      delete save.dataset.runtimeHostBound;
    }
    detachKeys();
    const keyboard = keyboardEl();
    if (keyboard) {
      keyboard.innerHTML = "";
      keyboard.classList.remove("runtime-keyboard-open");
    }
    keyboardOpen = false;
  }

  function loadScripts(base) {
    unbindHostSetup();
    const rootUrl = String(base || "");
    const normalized = rootUrl.endsWith("/") ? rootUrl : `${rootUrl}/`;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = `${normalized}runtime/shell.css`;
    document.head.appendChild(link);
    let index = 0;
    const next = () => {
      if (index >= FILES.length) return;
      const script = document.createElement("script");
      script.src = normalized + FILES[index];
      index += 1;
      script.onload = next;
      script.onerror = () => {
        showStatus("The runtime could not be loaded.", script.src);
      };
      document.body.appendChild(script);
    };
    next();
  }

  async function installedRecord(sourceUrl) {
    const record = readInstall();
    if (!record || record.sourceUrl !== sourceUrl) return null;
    if (typeof RT.runtimePathExists !== "function") return record;
    return (await RT.runtimePathExists(record.bootstrapPath)) ? record : null;
  }

  async function updateAndLoad(sourceUrl) {
    const previous = readInstall();
    let installed = await installedRecord(sourceUrl);
    if (installed?.retireRoot) installed = await retireStaleRuntime(installed);

    showStatus(installed ? "Checking for runtime updates…" : "Reading the runtime manifest…", sourceUrl);
    let manifest = null;
    let manifestError = null;
    try {
      manifest = await fetchManifestOnce(
        sourceUrl,
        installed ? INSTALLED_MANIFEST_TIMEOUT_MS : FIRST_MANIFEST_TIMEOUT_MS
      );
    } catch (err) {
      manifestError = err;
    }

    if (!manifest) {
      if (installed) {
        startInstalledRuntime(installed, sourceUrl);
        void backgroundRuntimeUpdate(sourceUrl, installed);
        return;
      }
      const bundled = String(config().runtimeBase || "").trim();
      if (bundled) {
        showStatus("The runtime could not be downloaded. Starting the copy included with this host.", manifestError?.message || "");
        loadScripts(bundled);
        return;
      }
      throw manifestError || new Error("Runtime manifest is unavailable");
    }

    if (installed && !isNewerVersion(manifest.version, installed.version)) {
      startInstalledRuntime(installed, sourceUrl);
      return;
    }

    showStatus(`Downloading runtime ${manifest.version}…`, sourceUrl);
    try {
      const record = await RT.installRuntimePackage(
        manifest,
        (message) => showStatus(message, sourceUrl),
        previous?.rootPath
      );
      writeInstall(installRecord(sourceUrl, record, ""));
      showStatus("Starting the runtime…", `${sourceUrl} · ${record.version}`);
      loadScripts(record.rootUrl);
    } catch (err) {
      if (installed) {
        showStatus("Update failed. Starting the last installed runtime…", err?.message || "");
        loadScripts(installed.rootUrl);
        return;
      }
      throw err;
    }
  }

  let keysAttached = false;

  function attachKeys() {
    if (keysAttached) return;
    keysAttached = true;
    document.addEventListener("keydown", onKeyDown, true);
  }

  function detachKeys() {
    if (!keysAttached) return;
    keysAttached = false;
    document.removeEventListener("keydown", onKeyDown, true);
  }

  function specOf(cell) {
    return typeof cell === "string" ? { char: cell } : cell;
  }

  function layout() {
    return LAYOUTS[mode];
  }

  function inputEl() { return document.getElementById("sourceUrlInput"); }
  function saveBtn() { return document.getElementById("sourceSaveBtn"); }
  function keyboardEl() { return document.getElementById("sourceKeyboard"); }
  function errorEl() { return document.getElementById("sourceError"); }

  function setError(message) {
    const el = errorEl();
    if (el) el.textContent = message || "";
  }

  function buildKeyboard() {
    const keyboard = keyboardEl();
    if (!keyboard) return;
    keyboard.innerHTML = "";
    layout().forEach((line, rowIndex) => {
      const rowEl = document.createElement("div");
      rowEl.className = "runtime-kb-row";
      line.forEach((cell, colIndex) => {
        const spec = specOf(cell);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "runtime-key";
        if (spec.action || spec.insert) button.classList.add("runtime-key-action");
        if (spec.wide === 2) button.classList.add("wide-2");
        if (spec.wide === 3) button.classList.add("wide-3");
        button.textContent = spec.label || spec.char;
        button.dataset.row = String(rowIndex);
        button.dataset.col = String(colIndex);
        button.addEventListener("click", (event) => {
          event.preventDefault();
          applySpec(spec);
        });
        rowEl.appendChild(button);
      });
      keyboard.appendChild(rowEl);
    });
  }

  function focusKey(nextRow, nextCol) {
    const lines = layout();
    row = Math.max(0, Math.min(lines.length - 1, nextRow));
    col = Math.max(0, Math.min(lines[row].length - 1, nextCol));
    const key = keyboardEl()?.querySelector(`.runtime-key[data-row="${row}"][data-col="${col}"]`);
    if (key) key.focus();
  }

  function openKeyboard() {
    buildKeyboard();
    keyboardEl()?.classList.add("runtime-keyboard-open");
    keyboardOpen = true;
    focusKey(0, 0);
  }

  function closeKeyboard(focusSave) {
    keyboardEl()?.classList.remove("runtime-keyboard-open");
    keyboardOpen = false;
    if (focusSave) saveBtn()?.focus();
    else inputEl()?.focus();
  }

  function applySpec(spec) {
    const input = inputEl();
    if (!input) return;
    if (spec.action === "backspace") {
      input.value = input.value.slice(0, -1);
      return;
    }
    if (spec.action === "clear") {
      input.value = "";
      return;
    }
    if (spec.action === "done") {
      closeKeyboard(true);
      return;
    }
    if (spec.action === "togglemode") {
      mode = mode === "letters" ? "symbols" : "letters";
      buildKeyboard();
      focusKey(layout().length - 1, 0);
      return;
    }
    if (typeof spec.insert === "string") input.value += spec.insert;
    else if (typeof spec.char === "string") input.value += spec.char;
  }

  function chosenUrl() {
    const typed = String(inputEl()?.value || "").trim();
    return resolveManifestUrl(typed || defaultRuntimeUrl());
  }

  function onSaveClick(event) {
    event.preventDefault();
    void saveRuntimeUrl();
  }

  async function saveRuntimeUrl() {
    if (busy) return;
    const sourceUrl = chosenUrl();
    if (!resolveManifestUrl(sourceUrl)) {
      setError("Enter an http:// or https:// runtime address, or leave it empty to use the default.");
      return;
    }
    busy = true;
    if (saveBtn()) saveBtn().disabled = true;
    setError("");
    try { localStorage.removeItem(OPEN_SETUP_KEY); } catch { /* ignore */ }
    detachKeys();
    writeSource(sourceUrl);
    try {
      await updateAndLoad(sourceUrl);
    } catch (err) {
      busy = false;
      if (saveBtn()) saveBtn().disabled = false;
      document.documentElement.dataset.runtime = "setup";
      attachKeys();
      setError(err?.message || "The runtime could not be downloaded.");
    }
  }

  function onKeyDown(event) {
    if (document.documentElement.dataset.runtime !== "setup") return;
    const key = event.key;
    const code = event.keyCode;
    const enter = key === "Enter" || code === 13;
    const left = key === "ArrowLeft" || code === 37;
    const right = key === "ArrowRight" || code === 39;
    const up = key === "ArrowUp" || code === 38;
    const down = key === "ArrowDown" || code === 40;
    const backspace = key === "Backspace" || code === 8;
    const back = key === "XF86Back" || key === "GoBack" || key === "Escape" || code === 10009 || code === 27;
    const printable = key && key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey;
    const active = document.activeElement;
    const onInput = active === inputEl();
    const onSave = active === saveBtn();
    const onKey = !!(active && active.classList && active.classList.contains("runtime-key"));

    if (printable) {
      event.preventDefault();
      if (inputEl()) inputEl().value += key;
      return;
    }
    if (backspace && !keyboardOpen) {
      event.preventDefault();
      if (inputEl()) inputEl().value = inputEl().value.slice(0, -1);
      return;
    }
    if (keyboardOpen) {
      if (back) {
        event.preventDefault();
        closeKeyboard(false);
        return;
      }
      if (onKey) {
        const lines = layout();
        if (left) {
          event.preventDefault();
          focusKey(row, col > 0 ? col - 1 : lines[row].length - 1);
        } else if (right) {
          event.preventDefault();
          focusKey(row, col < lines[row].length - 1 ? col + 1 : 0);
        } else if (up) {
          event.preventDefault();
          focusKey(row - 1, col);
        } else if (down) {
          event.preventDefault();
          focusKey(row + 1, col);
        } else if (enter) {
          event.preventDefault();
          applySpec(specOf(lines[row][col]));
        }
        return;
      }
    }
    if (onInput && (enter || up)) {
      event.preventDefault();
      openKeyboard();
      return;
    }
    if (onInput && down) {
      event.preventDefault();
      saveBtn()?.focus();
      return;
    }
    if (onSave && up) {
      event.preventDefault();
      inputEl()?.focus();
      return;
    }
    if (onSave && enter) {
      event.preventDefault();
      void saveRuntimeUrl();
    }
  }

  function showSetup(current) {
    document.documentElement.dataset.runtime = "setup";
    const title = document.getElementById("runtimeTitle");
    const intro = document.getElementById("runtimeIntro");
    const builtin = document.getElementById("sourceBuiltinBtn");
    const input = inputEl();
    const save = saveBtn();
    if (title) title.textContent = "Runtime address";
    if (intro) {
      intro.textContent = `Enter the Runtime address for this screen. Leave it empty to download from ${defaultRuntimeUrl()} and check that address for updates each time the screen starts.`;
    }
    if (builtin) builtin.hidden = true;
    if (input) {
      input.readOnly = true;
      const savedDefault = resolveManifestUrl(defaultRuntimeUrl());
      input.value = current?.sourceUrl && current.sourceUrl !== savedDefault ? current.sourceUrl : "";
      input.placeholder = defaultRuntimeUrl();
    }
    if (save && save.dataset.runtimeHostBound !== "1") {
      save.dataset.runtimeHostBound = "1";
      save.disabled = false;
      save.textContent = "Continue";
      save.addEventListener("click", onSaveClick);
    } else if (save) {
      save.disabled = false;
      save.textContent = "Continue";
    }
    attachKeys();
    input?.focus();
  }

  function wantsSetup(source) {
    const params = new URLSearchParams(root.location.search);
    let reopen = false;
    try { reopen = localStorage.getItem(OPEN_SETUP_KEY) === "1"; } catch { reopen = false; }
    return params.get("runtimeSetup") === "1" || reopen || source.decided !== true;
  }

  async function start() {
    if (!canDownloadRuntime()) {
      loadScripts(config().runtimeBase || "../TomorrowOS Runtime/");
      return;
    }
    const source = readSource();
    if (wantsSetup(source)) {
      showSetup(source);
      return;
    }
    try {
      await updateAndLoad(source.sourceUrl || defaultRuntimeUrl());
    } catch (err) {
      showSetup(source);
      setError(err?.message || "The runtime could not be downloaded.");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => void start(), { once: true });
  } else {
    void start();
  }
})(window);
