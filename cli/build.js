import fs from "fs";
import path from "path";
import { execSync } from "child_process";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_ROOT = path.resolve(ROOT, "..", "TomorrowOS Runtime");
const args = process.argv.slice(2);

function getArg(name, defaultValue = null) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return defaultValue;
  return args[index + 1] || defaultValue;
}

const SIGN_PROFILE = getArg("sign", "Samsung");
const BUILD_DIR = path.join(ROOT, "build", "tizen");

function copyDir(src, dest) {
  if (!fs.existsSync(src)) throw new Error(`Source folder does not exist: ${src}`);
  fs.mkdirSync(dest, { recursive: true });
  for (const file of fs.readdirSync(src)) {
    const srcPath = path.join(src, file);
    const destPath = path.join(dest, file);
    if (fs.lstatSync(srcPath).isDirectory()) copyDir(srcPath, destPath);
    else fs.copyFileSync(srcPath, destPath);
  }
}

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

fs.rmSync(BUILD_DIR, { recursive: true, force: true });
copyDir(path.join(ROOT, "templates", "tizen"), BUILD_DIR);
copyDir(path.join(ROOT, "builtin"), path.join(BUILD_DIR, "builtin"));
copyDir(path.join(ROOT, "host"), path.join(BUILD_DIR, "host"));
copyDir(path.join(RUNTIME_ROOT, "runtime"), path.join(BUILD_DIR, "runtime"));
for (const file of ["runtime-config.js", "manifest.json"]) {
  copyFile(path.join(RUNTIME_ROOT, file), path.join(BUILD_DIR, file));
}
copyFile(path.join(ROOT, "index.html"), path.join(BUILD_DIR, "index.html"));
if (fs.existsSync(path.join(ROOT, "sssp_config.xml"))) {
  copyFile(path.join(ROOT, "sssp_config.xml"), path.join(BUILD_DIR, "sssp_config.xml"));
}
fs.writeFileSync(
  path.join(BUILD_DIR, "host-config.js"),
  "window.TOMORROWOS_HOST_CONFIG = { id: \"tizen\", runtimeBase: \"./\", defaultRuntimeUrl: \"https://tmr.sh/runtime\" };\n"
);

for (const file of fs.readdirSync(BUILD_DIR)) {
  if (file.endsWith(".wgt") || file.endsWith(".zip") || file === ".manifest.tmp" || file === ".delta.lst") {
    fs.rmSync(path.join(BUILD_DIR, file), { force: true });
  }
}

execSync(`tizen package -t wgt --sign ${SIGN_PROFILE}`, {
  cwd: BUILD_DIR,
  stdio: "inherit"
});

console.log(`Build complete: ${BUILD_DIR}`);
