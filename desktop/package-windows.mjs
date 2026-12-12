import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

process.chdir(path.resolve(import.meta.dirname, ".."));
const native = process.platform === "win32";
const target = native ? "x86_64-pc-windows-msvc" : "x86_64-pc-windows-gnu";
const args = ["--locked", "--manifest-path", "desktop/Cargo.toml", "--target", target, "--release", "--message-format=json-render-diagnostics"];
const build = execFileSync("cargo", [native ? "build" : "zigbuild", ...args], {
  encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 * 1024 * 1024,
}).trim().split("\n").map(line => JSON.parse(line));
const exe = build.find(msg => msg.target?.name === "codex-monitor" && msg.executable)?.executable;
if (!exe) throw new Error("Missing Windows executable");
const release = path.dirname(exe);
const name = "Codex Monitor";
const dir = path.join(release, name);
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir);
cpSync(exe, path.join(dir, name + ".exe"));
// GNU links the loader dynamically. MSVC links WebView2LoaderStatic.lib.
if (!native) {
  const loader = build.find(msg => msg.reason === "build-script-executed" && msg.package_id.includes("webview2-com-sys"));
  cpSync(path.join(loader.out_dir, "x64", "WebView2Loader.dll"), path.join(dir, "WebView2Loader.dll"));
}
for (const item of ["dist", "monitor", "package.json"]) cpSync(item, path.join(dir, item), { recursive: true });
const zip = path.join(release, "Codex-Monitor-windows-x64.zip");
execFileSync("tar", ["-a", "-cf", zip, "-C", release, name], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
console.log(zip);
