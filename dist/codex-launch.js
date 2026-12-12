import { statSync } from "node:fs";
import path from "node:path";
function isRegularFile(file) {
    try {
        return statSync(file).isFile();
    }
    catch {
        return false;
    }
}
// Never send a user-supplied command line through cmd.exe or PowerShell. npm's
// Windows launchers can be replaced with the package's official Node entry.
export function resolveCodexLaunch(command, { platform = process.platform, env = process.env, isFile = isRegularFile, } = {}) {
    const direct = (file) => ({ command: file, prefix: [], executable: file });
    const script = (file) => ({ command: process.execPath, prefix: [file], executable: file });
    const win = platform === "win32";
    const paths = win ? path.win32 : path.posix;
    const name = paths.basename(command);
    const explicit = name !== command;
    if (win && explicit && /^codex\.js$/i.test(name))
        return script(command);
    if (explicit && (!win || !/^codex(?:\.(?:cmd|ps1))?$/i.test(name)))
        return direct(command);
    const dirs = explicit ? [paths.dirname(command)] : (env.PATH ?? env.Path ?? "")
        .split(paths.delimiter).map(dir => win ? dir.replace(/^"(.*)"$/, "$1") : dir)
        .filter(dir => paths.isAbsolute(dir));
    if (platform === "darwin" && command === "codex")
        dirs.push("/opt/homebrew/bin", "/usr/local/bin");
    if (win && /^codex(?:\.(?:exe|cmd|ps1))?$/i.test(name)) {
        if (!explicit && env.APPDATA && paths.isAbsolute(env.APPDATA))
            dirs.push(paths.join(env.APPDATA, "npm"));
        const shim = /\.(?:cmd|ps1)$/i.test(name);
        for (const dir of dirs) {
            const exe = paths.join(dir, "codex.exe");
            if (!shim && isFile(exe))
                return direct(exe);
            if (!isFile(paths.join(dir, shim ? name : "codex.cmd")))
                continue;
            const modules = paths.basename(dir).toLowerCase() === ".bin" ? paths.dirname(dir) : paths.join(dir, "node_modules");
            const js = paths.join(modules, "@openai", "codex", "bin", "codex.js");
            if (isFile(js))
                return script(js);
        }
        throw new Error("Codex CLI not found. Set CODEX_BIN to codex.exe or the official npm codex.cmd path.");
    }
    const file = dirs.map(dir => paths.join(dir, command)).find(isFile);
    if (file && name === "codex")
        return direct(file);
    return { ...direct(command), executable: file ?? command };
}
