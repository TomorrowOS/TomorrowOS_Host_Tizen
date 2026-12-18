// Guest file and remote-key services. Paths stay inside the guest folder.
// Remote keys are registered on the shell and forwarded to the app.
(function (root) {
  const RT = root.TomorrowOSRuntime || (root.TomorrowOSRuntime = {});
  const GUEST_ROOT = "downloads/tomorrowos/guest";
  const READ_LIMIT = 8 * 1024 * 1024;
  let downloadChain = Promise.resolve();
  let activeDownloadId = null;

  function tizenApi() {
    return root.tizen;
  }

  function safeGuestPath(input) {
    const raw = String(input || "").trim().replace(/\\/g, "/");
    if (!raw || raw.includes("..")) throw new Error("File path is not allowed");
    const relative = raw.replace(/^\/+/, "");
    const full = relative.startsWith(`${GUEST_ROOT}/`) || relative === GUEST_ROOT
      ? relative
      : `${GUEST_ROOT}/${relative}`;
    if (full !== GUEST_ROOT && !full.startsWith(`${GUEST_ROOT}/`)) {
      throw new Error("File path is not allowed");
    }
    return full;
  }

  // Accepts a guest-relative path, a downloads/ virtual path, or the file URL /
  // absolute path the shell returned earlier for a guest file.
  function guestPathFromInput(input) {
    let raw = String(input || "").trim();
    if (/^file:/i.test(raw)) {
      try {
        raw = decodeURIComponent(new URL(raw).pathname);
      } catch {
        raw = raw.replace(/^file:\/+/i, "/");
      }
    }
    raw = raw.replace(/\\/g, "/");
    const marker = "/tomorrowos/guest";
    const index = raw.toLowerCase().indexOf(marker);
    if (index >= 0 && !raw.toLowerCase().startsWith(GUEST_ROOT)) {
      raw = `${GUEST_ROOT}${raw.slice(index + marker.length)}`;
    }
    return safeGuestPath(raw.replace(/\/+$/, "") || GUEST_ROOT);
  }

  function cleanSegment(value) {
    return String(value || "").replace(/[^\w.\-]/g, "_").replace(/^\.+/, "").slice(0, 120);
  }

  function fileNameFromUrl(url) {
    let base = "file";
    try {
      base = decodeURIComponent(new URL(url).pathname.split("/").pop() || "file");
    } catch { /* keep fallback */ }
    return cleanSegment(base) || "file";
  }

  function resolveEntry(path, mode) {
    return new Promise((resolve, reject) => {
      const api = tizenApi();
      if (!api?.filesystem?.resolve) {
        reject(new Error("Filesystem is not available on this device"));
        return;
      }
      api.filesystem.resolve(path, resolve, reject, mode || "r");
    });
  }

  function ensureDir(path) {
    return resolveEntry(path, "r").catch(() => {
      const api = tizenApi();
      const parts = path.split("/");
      let current = "";
      const step = (index) => {
        if (index >= parts.length) return Promise.resolve();
        current += (index === 0 ? "" : "/") + parts[index];
        const target = current;
        return resolveEntry(target, "r").catch(() => resolveEntry(parts.slice(0, index).join("/") || "downloads", "rw").then((parent) => {
          parent.createDirectory(parts[index]);
        })).then(() => step(index + 1));
      };
      if (!api?.filesystem) return Promise.reject(new Error("Filesystem is not available on this device"));
      return step(0);
    });
  }

  function toFileUrl(path) {
    return resolveEntry(path, "r").then((entry) => {
      if (typeof entry?.toURI === "function") return entry.toURI();
      const fullPath = entry?.fullPath || path;
      return fullPath.startsWith("/") ? `file://${fullPath}` : `file:///${fullPath}`;
    });
  }

  function downloadGuestFile(args, onProgress) {
    const url = typeof args?.url === "string" ? args.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) throw new Error("Download URL must be http(s)");
    const api = tizenApi();
    if (!api?.download?.start || !api.DownloadRequest) {
      throw new Error("Download is not available on this device");
    }
    const fileName = cleanSegment(args.fileName) || fileNameFromUrl(url);
    const run = downloadChain.then(() => ensureDir(GUEST_ROOT).then(() => new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeDownloadId = null;
        fn(value);
      };
      // Large files are allowed; only a download with no progress for 2 minutes fails.
      let timer = null;
      const armStallTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          try { if (activeDownloadId != null) api.download.cancel(activeDownloadId); } catch { /* ignore */ }
          finish(reject, new Error("Download stalled"));
        }, 120000);
      };
      armStallTimer();
      try {
        const request = new api.DownloadRequest(url, GUEST_ROOT, fileName);
        activeDownloadId = api.download.start(request, {
          onprogress(id, receivedSize, totalSize) {
            armStallTimer();
            if (typeof onProgress === "function") onProgress({ url, receivedSize, totalSize });
          },
          oncompleted(id, fullPath) {
            let path = `${GUEST_ROOT}/${fileName}`;
            try { path = guestPathFromInput(fullPath); } catch { /* keep requested name */ }
            toFileUrl(fullPath).then(
              (fileUrl) => finish(resolve, { path, fullPath, fileUrl, fileName: path.split("/").pop() }),
              (err) => finish(reject, err)
            );
          },
          onfailed(id, error) {
            finish(reject, new Error(error?.message || "Download failed"));
          },
          oncanceled() {
            finish(reject, new Error("Download canceled"));
          }
        });
      } catch (err) {
        finish(reject, err);
      }
    })));
    downloadChain = run.catch(() => {});
    return run;
  }

  function cancelGuestDownload() {
    const api = tizenApi();
    if (activeDownloadId != null && api?.download?.cancel) {
      try { api.download.cancel(activeDownloadId); } catch { /* ignore */ }
    }
    activeDownloadId = null;
    return { ok: true };
  }

  async function statGuestFile(args) {
    const path = guestPathFromInput(args?.path);
    const entry = await resolveEntry(path, "r").catch(() => null);
    if (!entry) return { path, exists: false };
    let fileUrl = null;
    try { fileUrl = typeof entry.toURI === "function" ? entry.toURI() : null; } catch { /* ignore */ }
    return {
      path,
      exists: true,
      isDirectory: !!entry.isDirectory,
      size: Number(entry.fileSize) || 0,
      fileUrl
    };
  }

  function findFileByName(path, fileName, depthLeft) {
    return resolveEntry(path, "r").then((entry) => new Promise((resolve) => {
      if (!entry?.isDirectory || depthLeft < 0) {
        resolve(null);
        return;
      }
      entry.listFiles(async (children) => {
        const list = Array.isArray(children) ? children : [];
        for (const child of list) {
          if (child && !child.isDirectory && child.name === fileName) {
            resolve(`${path}/${child.name}`);
            return;
          }
        }
        for (const child of list) {
          if (!child?.isDirectory) continue;
          const found = await findFileByName(`${path}/${child.name}`, fileName, depthLeft - 1).catch(() => null);
          if (found) {
            resolve(found);
            return;
          }
        }
        resolve(null);
      }, () => resolve(null));
    }));
  }

  async function extractGuestArchive(args) {
    const source = guestPathFromInput(args?.path);
    const archiveApi = tizenApi()?.archive;
    if (typeof archiveApi?.open !== "function") {
      throw new Error("Archive extraction is not available on this device");
    }
    const folder = String(args?.folder || "")
      .split("/")
      .map(cleanSegment)
      .filter(Boolean)
      .join("/") || `archive_${Date.now()}`;
    const target = safeGuestPath(folder);
    const entry = String(args?.entry || "index.html").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!entry || entry.includes("..")) throw new Error("Entry path is not allowed");

    await ensureDir(target);
    await new Promise((resolve, reject) => {
      archiveApi.open(source, "r", (archive) => {
        try {
          archive.extractAll(target, () => {
            try { archive.close(); } catch { /* ignore */ }
            resolve();
          }, (err) => {
            try { archive.close(); } catch { /* ignore */ }
            reject(new Error(err?.message || "Archive extraction failed"));
          });
        } catch (err) {
          try { archive.close(); } catch { /* ignore */ }
          reject(err);
        }
      }, (err) => reject(new Error(err?.message || "Archive could not be opened")));
    });

    let entryPath = `${target}/${entry}`;
    const direct = await resolveEntry(entryPath, "r").catch(() => null);
    if (!direct || direct.isDirectory) {
      entryPath = await findFileByName(target, entry.split("/").pop(), 4).catch(() => null);
    }
    if (!entryPath) throw new Error("Entry file was not found in the archive");
    return { rootPath: target, entryPath, entryUrl: await toFileUrl(entryPath) };
  }

  async function readGuestFile(args) {
    const path = guestPathFromInput(args?.path);
    const file = await resolveEntry(path, "r");
    if (!file || file.isDirectory) throw new Error("File was not found");
    const size = Number(file.fileSize) || 0;
    if (size > READ_LIMIT) throw new Error("File is too large to read through the SDK");
    const dataBase64 = await new Promise((resolve, reject) => {
      file.openStream("r", (stream) => {
        try {
          const data = stream.readBase64(size);
          stream.close();
          resolve(data);
        } catch (err) {
          try { stream.close(); } catch { /* ignore */ }
          reject(err);
        }
      }, (err) => reject(new Error(err?.message || "Failed to read file")), "UTF-8");
    });
    return { path, dataBase64 };
  }

  async function writeGuestFile(args) {
    const path = guestPathFromInput(args?.path);
    if (path === GUEST_ROOT) throw new Error("File path is not allowed");
    const text = args?.text == null ? "" : String(args.text);
    if (text.length > READ_LIMIT) throw new Error("File is too large to write through the SDK");
    const parentPath = path.split("/").slice(0, -1).join("/");
    const name = path.split("/").pop();
    if (!name) throw new Error("File path is not allowed");
    await ensureDir(parentPath);
    const parent = await resolveEntry(parentPath, "rw");
    let file = null;
    try { file = parent.resolve(name); } catch { file = null; }
    if (!file || file.isDirectory) {
      try { file = parent.createFile(name); } catch { file = parent.resolve(name); }
    }
    if (!file || file.isDirectory) throw new Error("Failed to open file for write");
    await new Promise((resolve, reject) => {
      file.openStream("w", (stream) => {
        try {
          stream.write(text);
          stream.close();
          resolve();
        } catch (err) {
          try { stream.close(); } catch { /* ignore */ }
          reject(err);
        }
      }, (err) => reject(new Error(err?.message || "Failed to open file for write")), "UTF-8");
    });
    return { path, fileUrl: await toFileUrl(path) };
  }

  async function removeGuestFile(args) {
    const path = guestPathFromInput(args?.path);
    if (path === GUEST_ROOT) throw new Error("File path is not allowed");
    const api = tizenApi();
    const file = await resolveEntry(path, "rw").catch(() => null);
    if (!file) return { ok: true, removed: false };
    const parentPath = path.split("/").slice(0, -1).join("/");
    const name = path.split("/").pop();
    const parent = await resolveEntry(parentPath, "rw");
    await new Promise((resolve, reject) => {
      const done = () => resolve();
      const fail = (err) => reject(new Error(err?.message || "Failed to remove file"));
      if (file.isDirectory) parent.deleteDirectory(name, true, done, fail);
      else parent.deleteFile(name, done, fail);
    });
    return { ok: true, removed: true };
  }

  function registerGuestInput(onKey) {
    const device = tizenApi()?.tvinputdevice;
    const names = [
      "ColorF0Red", "MediaRed", "ColorF1Green", "MediaGreen",
      "ColorF2Yellow", "ColorF3Blue",
      "MediaPlay", "MediaPause", "MediaStop", "MediaFastForward", "MediaRewind", "Exit"
    ];
    const registered = [];
    if (typeof device?.registerKey === "function") {
      names.concat(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]).forEach((name) => {
        try {
          device.registerKey(name);
          registered.push(name);
        } catch { /* this firmware uses another name */ }
      });
    }
    if (!root.__tomorrowOsGuestKeys) {
      root.__tomorrowOsGuestKeys = true;
      root.addEventListener("keydown", (event) => {
        if (root.document?.documentElement?.dataset?.runtime !== "external") return;
        onKey({ key: event.key || "", keyCode: event.keyCode || 0 });
      }, true);
    }
    return { registered };
  }

  // Built-in application file services. Scoped to `downloads/tomorrowos` and
  // never exposed to third-party apps through the runtime bridge.
  const BUILTIN_ROOT = "downloads/tomorrowos";
  let builtinDownloadChain = Promise.resolve();
  const activeBuiltinDownloadIds = new Set();

  function safeBuiltinPath(input) {
    const raw = String(input || "").trim().replace(/\\/g, "/");
    if (!raw || raw.includes("..")) throw new Error("Builtin file path is not allowed");
    const relative = raw.replace(/^\/+/, "");
    const full = relative.startsWith(`${BUILTIN_ROOT}/`) || relative === BUILTIN_ROOT
      ? relative
      : `${BUILTIN_ROOT}/${relative}`;
    if (full !== BUILTIN_ROOT && !full.startsWith(`${BUILTIN_ROOT}/`)) {
      throw new Error("Builtin file path is not allowed");
    }
    return full;
  }

  function builtinPathFromInput(input) {
    let raw = String(input || "").trim();
    if (/^file:/i.test(raw)) {
      try {
        raw = decodeURIComponent(new URL(raw).pathname);
      } catch {
        raw = raw.replace(/^file:\/+/i, "/");
      }
    }
    raw = raw.replace(/\\/g, "/");
    const marker = "/tomorrowos";
    const index = raw.toLowerCase().indexOf(marker);
    if (index >= 0 && !raw.toLowerCase().startsWith(BUILTIN_ROOT)) {
      raw = `${BUILTIN_ROOT}${raw.slice(index + marker.length)}`;
    }
    return safeBuiltinPath(raw.replace(/\/+$/, "") || BUILTIN_ROOT);
  }

  function toPlayableBuiltinUri(localPath) {
    const value = String(localPath || "");
    if (/^(file|https?|blob|data):/i.test(value)) return value;
    if (value.startsWith("/")) return `file://${value}`;
    return value;
  }

  async function builtinExists(path) {
    if (typeof path !== "string" || !path.trim()) return false;
    if (!tizenApi()?.filesystem?.resolve) return true;
    try {
      await resolveEntry(path, "r");
      return true;
    } catch {
      try {
        await resolveEntry(builtinPathFromInput(path), "r");
        return true;
      } catch {
        return false;
      }
    }
  }

  async function builtinStat(path) {
    const resolveAny = async () => {
      try { return await resolveEntry(path, "r"); } catch { /* try virtual path */ }
      return resolveEntry(builtinPathFromInput(path), "r");
    };
    try {
      const entry = await resolveAny();
      const fileUrl = typeof entry?.toURI === "function"
        ? entry.toURI()
        : toPlayableBuiltinUri(entry?.fullPath || path);
      return {
        exists: true,
        isDirectory: entry?.isDirectory === true,
        size: Number(entry?.fileSize) || 0,
        fullPath: entry?.fullPath || path,
        fileUrl
      };
    } catch {
      return { exists: false, isDirectory: false, size: 0, fullPath: null, fileUrl: null };
    }
  }

  function builtinReadMagicHex(path, byteCount) {
    return new Promise((resolve) => {
      const api = tizenApi();
      if (!api?.filesystem?.resolve) {
        resolve(null);
        return;
      }
      const openAndRead = (entry) => {
        if (!entry || entry.isDirectory) return resolve(null);
        try {
          entry.openStream(
            "r",
            (stream) => {
              try {
                const size = Math.min(byteCount || 16, Number(entry.fileSize) || (byteCount || 16));
                const dataBase64 = stream.readBase64(size);
                stream.close();
                const binary = atob(String(dataBase64 || ""));
                let hex = "";
                for (let i = 0; i < binary.length; i += 1) {
                  hex += binary.charCodeAt(i).toString(16).padStart(2, "0") + " ";
                }
                resolve(hex.trim() || null);
              } catch {
                try { stream.close(); } catch { /* ignore */ }
                resolve(null);
              }
            },
            () => resolve(null),
            "UTF-8"
          );
        } catch {
          resolve(null);
        }
      };
      resolveEntry(path, "r").then(openAndRead).catch(() => {
        resolveEntry(builtinPathFromInput(path), "r").then(openAndRead).catch(() => resolve(null));
      });
    });
  }

  function builtinFindFile(rootPath, fileName, maxDepth) {
    const api = tizenApi();
    if (!api?.filesystem?.resolve) return Promise.resolve(null);
    const safeRoot = safeBuiltinPath(rootPath);
    function walk(path, depthLeft) {
      return new Promise((resolve) => {
        api.filesystem.resolve(
          path,
          (entry) => {
            if (!entry || !entry.isDirectory || depthLeft < 0) return resolve(null);
            entry.listFiles(
              async (children) => {
                for (let i = 0; i < children.length; i += 1) {
                  const child = children[i];
                  if (child && !child.isDirectory && child.name === fileName) {
                    return resolve(child.fullPath || null);
                  }
                }
                for (let i = 0; i < children.length; i += 1) {
                  const child = children[i];
                  if (!child?.isDirectory) continue;
                  const found = await walk(child.fullPath, depthLeft - 1);
                  if (found) return resolve(found);
                }
                return resolve(null);
              },
              () => resolve(null)
            );
          },
          () => resolve(null),
          "r"
        );
      });
    }
    return walk(safeRoot, Number.isFinite(maxDepth) ? maxDepth : 4);
  }

  async function builtinToUrl(path) {
    if (typeof path !== "string" || !path.trim()) return path;
    if (!tizenApi()?.filesystem?.resolve) return toPlayableBuiltinUri(path);
    try {
      return await toFileUrl(path);
    } catch {
      return toPlayableBuiltinUri(path);
    }
  }

  function builtinDownload(args, onProgress) {
    const url = typeof args?.url === "string" ? args.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error("Download URL must be http(s)"));
    const api = tizenApi();
    if (!api?.download?.start || !api.DownloadRequest) {
      return Promise.reject(new Error("Download is not available on this device"));
    }
    const destination = safeBuiltinPath(args?.destination || `${BUILTIN_ROOT}/staging`);
    const fileName = cleanSegment(args?.fileName) || fileNameFromUrl(url);
    const run = builtinDownloadChain.then(() => ensureDir(destination).then(() => new Promise((resolve, reject) => {
      let downloadId = null;
      try {
        const request = new api.DownloadRequest(url, destination, fileName);
        downloadId = api.download.start(request, {
          onprogress(id, receivedSize, totalSize) {
            if (typeof onProgress === "function") onProgress(receivedSize, totalSize);
          },
          oncompleted(id, fullPath) {
            activeBuiltinDownloadIds.delete(id);
            resolve(fullPath);
          },
          onfailed(id, error) {
            activeBuiltinDownloadIds.delete(id);
            reject(new Error(`${error?.name || "DownloadError"}: ${error?.message || "Download failed"}`));
          },
          oncanceled(id) {
            activeBuiltinDownloadIds.delete(id);
            reject(new Error("Download canceled"));
          },
          onpaused() {}
        });
        activeBuiltinDownloadIds.add(downloadId);
      } catch (err) {
        if (downloadId != null) activeBuiltinDownloadIds.delete(downloadId);
        reject(err);
      }
    })));
    builtinDownloadChain = run.catch(() => {});
    return run;
  }

  function builtinCancelDownload() {
    const api = tizenApi();
    if (!api?.download?.cancel) return;
    Array.from(activeBuiltinDownloadIds).forEach((id) => {
      try { api.download.cancel(id); } catch { /* ignore */ }
      activeBuiltinDownloadIds.delete(id);
    });
    builtinDownloadChain = Promise.resolve();
  }

  async function builtinExtract(archivePath, targetDir) {
    const api = tizenApi();
    if (!api?.archive?.open) {
      throw new Error("Archive API is not available on this device");
    }
    const safeTarget = safeBuiltinPath(targetDir);
    await ensureDir(safeTarget);
    return new Promise((resolve, reject) => {
      try {
        api.archive.open(
          archivePath,
          "r",
          (archive) => {
            try {
              archive.extractAll(
                safeTarget,
                () => {
                  try { archive.close(); } catch { /* ignore */ }
                  resolve(safeTarget);
                },
                (err) => {
                  try { archive.close(); } catch { /* ignore */ }
                  reject(new Error(`Widget extract failed: ${err?.message || err?.name || err}`));
                }
              );
            } catch (err) {
              try { archive.close(); } catch { /* ignore */ }
              reject(err);
            }
          },
          (err) => reject(new Error(`Open widget archive failed: ${err?.message || err?.name || err}`))
        );
      } catch (err) {
        reject(err);
      }
    });
  }

  RT.builtinFiles = {
    mediaDir: `${BUILTIN_ROOT}/staging`,
    widgetRoot: `${BUILTIN_ROOT}/current/widgets`,
    ensureDir(path) { return ensureDir(safeBuiltinPath(path)); },
    exists: builtinExists,
    stat: builtinStat,
    findFile: builtinFindFile,
    toUrl: builtinToUrl,
    toPlayableUri: toPlayableBuiltinUri,
    download: builtinDownload,
    cancelDownload: builtinCancelDownload,
    extract: builtinExtract,
    readMagicHex: builtinReadMagicHex
  };

  RT.safeGuestPath = safeGuestPath;
  RT.guestPathFromInput = guestPathFromInput;
  RT.statGuestFile = statGuestFile;
  RT.extractGuestArchive = extractGuestArchive;
  RT.downloadGuestFile = downloadGuestFile;
  RT.cancelGuestDownload = cancelGuestDownload;
  RT.readGuestFile = readGuestFile;
  RT.writeGuestFile = writeGuestFile;
  RT.removeGuestFile = removeGuestFile;
  RT.registerGuestInput = registerGuestInput;
})(typeof globalThis !== "undefined" ? globalThis : this);
