(function (root) {
  const RT = root.TomorrowOSRuntime || (root.TomorrowOSRuntime = {});

  const APPS_ROOT = "downloads/tomorrowos/apps";
  const STAGING_ROOT = `${APPS_ROOT}/staging`;

  function tizenApi() {
    return root.tizen;
  }

  function resolveEntry(path, mode) {
    return new Promise((resolve, reject) => {
      const api = tizenApi();
      if (!api?.filesystem?.resolve) {
        reject(new Error("Tizen filesystem API is not available"));
        return;
      }
      api.filesystem.resolve(path, resolve, reject, mode || "r");
    });
  }

  function pathExists(path) {
    if (!path) return Promise.resolve(false);
    return resolveEntry(path, "r").then(
      () => true,
      () => false
    );
  }

  // Same virtual-path directory creation the built-in player uses for media.
  function ensureDir(path) {
    return new Promise((resolve, reject) => {
      const api = tizenApi();
      api.filesystem.resolve(
        path,
        () => resolve(),
        () => {
          const parts = path.split("/");
          let current = "";

          function createNext(index) {
            if (index >= parts.length) {
              resolve();
              return;
            }
            current += (index === 0 ? "" : "/") + parts[index];
            api.filesystem.resolve(
              current,
              () => createNext(index + 1),
              () => {
                api.filesystem.resolve(
                  parts.slice(0, index).join("/") || "downloads",
                  (parent) => {
                    try {
                      parent.createDirectory(parts[index]);
                    } catch (err) {
                      reject(err);
                      return;
                    }
                    createNext(index + 1);
                  },
                  reject,
                  "rw"
                );
              },
              "rw"
            );
          }

          createNext(0);
        },
        "rw"
      );
    });
  }

  function listFiles(entry) {
    return new Promise((resolve) => {
      try {
        entry.listFiles(resolve, () => resolve([]));
      } catch {
        resolve([]);
      }
    });
  }

  async function removeTree(virtualPath) {
    if (!virtualPath || !tizenApi()?.filesystem) return;
    let entry;
    try {
      entry = await resolveEntry(virtualPath, "rw");
    } catch {
      return;
    }
    if (!entry.isDirectory) return;

    const children = await listFiles(entry);
    for (const child of children) {
      const childPath = child.fullPath || `${virtualPath}/${child.name}`;
      if (child.isDirectory) {
        await removeTree(childPath);
      } else {
        await new Promise((resolve) => {
          try {
            entry.deleteFile(child.fullPath || child.name, resolve, resolve);
          } catch {
            resolve();
          }
        });
      }
    }

    const parts = String(virtualPath).split("/");
    const name = parts.pop();
    const parentPath = parts.join("/");
    if (!name || !parentPath) return;
    await new Promise((resolve) => {
      tizenApi().filesystem.resolve(
        parentPath,
        (parent) => {
          try {
            parent.deleteDirectory(name, true, resolve, resolve);
          } catch {
            resolve();
          }
        },
        () => resolve(),
        "rw"
      );
    });
  }

  function downloadFile(url, fileName, onProgress) {
    return new Promise((resolve, reject) => {
      const api = tizenApi();
      if (!api?.download?.start || !api.DownloadRequest) {
        reject(new Error("Tizen download API is not available"));
        return;
      }
      let downloadId = null;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        try {
          if (downloadId != null) api.download.cancel(downloadId);
        } catch { /* ignore */ }
        finish(reject, new Error("Download timed out"));
      }, 120000);

      try {
        const request = new api.DownloadRequest(url, STAGING_ROOT, fileName);
        const listener = {
          onprogress(id, receivedSize, totalSize) {
            if (typeof onProgress === "function") onProgress(receivedSize, totalSize);
          },
          oncompleted(id, fullPath) {
            finish(resolve, fullPath);
          },
          onfailed(id, error) {
            finish(reject, new Error(`${error?.name || "DownloadError"}: ${error?.message || "failed"}`));
          },
          oncanceled() {
            finish(reject, new Error("Download canceled"));
          }
        };
        downloadId = api.download.start(request, listener);
      } catch (err) {
        finish(reject, err);
      }
    });
  }

  function extractArchive(packagePath, targetDir) {
    return new Promise((resolve, reject) => {
      const api = tizenApi();
      if (!api?.archive?.open) {
        reject(new Error("Tizen archive API is not available"));
        return;
      }
      try {
        api.archive.open(
          packagePath,
          "r",
          (archive) => {
            try {
              archive.extractAll(
                targetDir,
                () => {
                  try { archive.close(); } catch { /* ignore */ }
                  resolve(targetDir);
                },
                (err) => {
                  try { archive.close(); } catch { /* ignore */ }
                  reject(new Error(`Package extract failed: ${err?.message || err?.name || err}`));
                }
              );
            } catch (err) {
              try { archive.close(); } catch { /* ignore */ }
              reject(err);
            }
          },
          (err) => reject(new Error(`Open package failed: ${err?.message || err?.name || err}`))
        );
      } catch (err) {
        reject(err);
      }
    });
  }

  function findFileByName(rootPath, fileName, depthLeft) {
    if (depthLeft < 0) return Promise.resolve(null);
    return resolveEntry(rootPath, "r").then(
      (entry) =>
        new Promise((resolve) => {
          if (!entry?.isDirectory) {
            resolve(null);
            return;
          }
          entry.listFiles(
            async (children) => {
              for (const child of children) {
                if (child && !child.isDirectory && child.name === fileName) {
                  resolve(child.fullPath || `${rootPath}/${child.name}`);
                  return;
                }
              }
              for (const child of children) {
                if (!child?.isDirectory) continue;
                const found = await findFileByName(child.fullPath || `${rootPath}/${child.name}`, fileName, depthLeft - 1);
                if (found) {
                  resolve(found);
                  return;
                }
              }
              resolve(null);
            },
            () => resolve(null)
          );
        }),
      () => null
    );
  }

  function isInsideRoot(rootPath, filePath) {
    return Promise.all([
      resolveEntry(rootPath, "r").catch(() => null),
      resolveEntry(filePath, "r").catch(() => null)
    ]).then(([rootEntry, fileEntry]) => {
      const rootFull = String(rootEntry?.fullPath || rootPath || "");
      const fileFull = String(fileEntry?.fullPath || "");
      if (!rootFull || !fileFull) return false;
      const prefix = rootFull.endsWith("/") ? rootFull : `${rootFull}/`;
      return fileFull === rootFull || fileFull.startsWith(prefix);
    });
  }

  async function resolveEntryFile(rootPath, entry) {
    const direct = `${rootPath}/${entry}`.replace(/\/+/g, "/");
    if ((await pathExists(direct)) && (await isInsideRoot(rootPath, direct))) return direct;
    const baseName = entry.split("/").pop();
    const found = await findFileByName(rootPath, baseName, 4);
    if (found && (await isInsideRoot(rootPath, found))) return found;
    return null;
  }

  function toFileUrl(path) {
    return resolveEntry(path, "r").then(
      (entry) => {
        if (typeof entry?.toURI === "function") return entry.toURI();
        const fullPath = entry?.fullPath || path;
        return fullPath.startsWith("/") ? `file://${fullPath}` : `file:///${fullPath}`;
      },
      () => (String(path).startsWith("/") ? `file://${path}` : `file:///${path}`)
    );
  }

  async function install(manifest, options) {
    const onStatus = options.onStatus || function () {};
    await ensureDir(APPS_ROOT);
    await ensureDir(STAGING_ROOT);

    const sourceHash = RT.hashString(options.sourceUrl);
    const appSegment = `${RT.safeSegment(manifest.appId, "app")}_${sourceHash}`;
    const versionSegment = RT.safeSegment(manifest.version, "version");
    const versionRoot = `${APPS_ROOT}/${appSegment}/versions/${versionSegment}`;

    await removeTree(versionRoot);
    await ensureDir(`${APPS_ROOT}/${appSegment}/versions`);
    await ensureDir(versionRoot);

    const fileName = `pkg_${sourceHash}_${Date.now()}.zip`;
    const packagePath = await downloadFile(RT.uncachedUrl(manifest.packageUrl, manifest.version), fileName, (received, total) => {
      if (total > 0) {
        onStatus(`Downloading ${manifest.appId} ${manifest.version}… ${Math.floor((received / total) * 100)}%`);
      }
    });

    onStatus("Validating the application package…");
    await extractArchive(packagePath, versionRoot);
    const entryPath = await resolveEntryFile(versionRoot, manifest.entry);
    if (!entryPath) {
      await removeTree(versionRoot);
      throw new Error(`Package does not contain ${manifest.entry}`);
    }
    const entryUrl = await toFileUrl(entryPath);

    const record = {
      appId: manifest.appId,
      version: manifest.version,
      packageUrl: manifest.packageUrl,
      entry: manifest.entry,
      rootPath: versionRoot,
      entryPath,
      entryUrl,
      installedAt: new Date().toISOString()
    };

    const obsolete = RT.commitInstalledApp(options.sourceUrl, record);
    if (obsolete?.rootPath && obsolete.rootPath !== record.rootPath) {
      await removeTree(obsolete.rootPath);
    }
    if (packagePath) {
      try {
        const file = await resolveEntry(packagePath, "rw");
        const parentPath = String(packagePath).split("/").slice(0, -1).join("/");
        const parent = await resolveEntry(parentPath, "rw");
        await new Promise((resolve) => {
          try {
            parent.deleteFile(file.fullPath || packagePath, resolve, resolve);
          } catch {
            resolve();
          }
        });
      } catch { /* staging cleanup is best-effort */ }
    }
    return record;
  }

  function uncachedPackageUrl(url, token) {
    const next = new URL(url);
    next.searchParams.set("tomorrowos", String(token || Date.now()));
    return next.href;
  }

  function runtimePackageRoot(bootstrapPath, versionRoot) {
    const normalized = String(bootstrapPath || "").replace(/\\/g, "/");
    const marker = "/runtime/bootstrap.js";
    const index = normalized.toLowerCase().lastIndexOf(marker);
    return index >= 0 ? normalized.slice(0, index) : versionRoot;
  }

  // The host installs the shared runtime before the runtime's own updater exists.
  async function installRuntimePackage(manifest, onStatus, previousRoot) {
    const status = typeof onStatus === "function" ? onStatus : function () {};
    const rootDir = "downloads/tomorrowos/host-runtime";
    await ensureDir(rootDir);
    await ensureDir(`${rootDir}/versions`);
    await ensureDir(STAGING_ROOT);

    const versionSegment = String(manifest.version || "version").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "version";
    const versionRoot = `${rootDir}/versions/${versionSegment}`;
    await removeTree(versionRoot);
    await ensureDir(versionRoot);

    const fileName = `runtime_${Date.now()}.zip`;
    const packagePath = await downloadFile(uncachedPackageUrl(manifest.packageUrl, manifest.version), fileName, (received, total) => {
      if (total > 0) {
        status(`Downloading runtime ${manifest.version}… ${Math.floor((received / total) * 100)}%`);
      }
    });

    status("Validating the runtime package…");
    await extractArchive(packagePath, versionRoot);
    const bootstrapPath = await resolveEntryFile(versionRoot, "runtime/bootstrap.js");
    if (!bootstrapPath) {
      await removeTree(versionRoot);
      throw new Error("Runtime package does not contain runtime/bootstrap.js");
    }
    const packageRoot = runtimePackageRoot(bootstrapPath, versionRoot);
    let rootUrl = await toFileUrl(packageRoot);
    if (rootUrl && !rootUrl.endsWith("/")) rootUrl += "/";
    if (previousRoot && previousRoot !== packageRoot && previousRoot !== versionRoot) {
      await removeTree(previousRoot);
    }

    try {
      const file = await resolveEntry(packagePath, "rw");
      const parentPath = String(packagePath).split("/").slice(0, -1).join("/");
      const parent = await resolveEntry(parentPath, "rw");
      await new Promise((resolve) => {
        try { parent.deleteFile(file.fullPath || packagePath, resolve, resolve); } catch { resolve(); }
      });
    } catch { /* staging cleanup is best-effort */ }

    return {
      version: manifest.version,
      rootPath: versionRoot,
      bootstrapPath,
      rootUrl
    };
  }

  function createTizenPlatform() {
    return {
      readSlot: RT.readSourceSlot,
      entryExists(record) {
        return pathExists(record?.entryPath);
      },
      install,
      discard(record) {
        return removeTree(record?.rootPath);
      }
    };
  }

  function isTizenPlatform() {
    const api = tizenApi();
    return !!(api?.filesystem?.resolve && api?.download && api?.archive);
  }

  RT.createTizenPlatform = createTizenPlatform;
  RT.isTizenPlatform = isTizenPlatform;
  RT.installRuntimePackage = installRuntimePackage;
  RT.runtimePathExists = pathExists;
  RT.removeRuntimeTree = removeTree;
})(typeof globalThis !== "undefined" ? globalThis : this);
