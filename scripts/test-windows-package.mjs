import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const target = process.platform === "win32" ? "x86_64-pc-windows-msvc" : "x86_64-pc-windows-gnu";
const zip = path.resolve(process.argv[2] || "desktop/target/" + target + "/release/Codex-Monitor-windows-x64.zip");
const dir = mkdtempSync(path.join(os.tmpdir(), "监控 测试-"));
const root = path.join(dir, "Codex Monitor");
const data = path.join(dir, "data");
const cwd = path.join(dir, "project");
const script = name => path.join(root, "dist", name + ".js");
const run = (name, args) => execFileSync(process.execPath, [script(name), ...args], { cwd, encoding:"utf8", timeout:15000 });
function checkPE(file) {
  const bytes = readFileSync(path.join(root, file));
  const pe = bytes.readUInt32LE(0x3c);
  assert.equal(bytes.readUInt32LE(pe), 0x4550);
  assert.equal(bytes.readUInt16LE(pe + 4), 0x8664);
  assert.equal(bytes.readUInt16LE(pe + 24), 0x20b);
  return bytes;
}
try {
  execFileSync("tar", ["-xf", zip, "-C", dir]);
  const exe = checkPE("Codex Monitor.exe");
  assert.equal(exe.readUInt16LE(exe.readUInt32LE(0x3c) + 24 + 68), 2);
  if (exe.includes("WebView2Loader.dll")) checkPE("WebView2Loader.dll");
  mkdirSync(cwd);
  delete process.env.CODEX_ORCHESTRATOR_BROKER_SOCKET;
  Object.assign(process.env, {
    CODEX_ORCHESTRATOR_DATA_DIR:data, CODEX_APP_SERVER_CMD:process.execPath,
    CODEX_APP_SERVER_ARGS:JSON.stringify([path.join(import.meta.dirname, "mock-app-server.mjs")]),
    CODEX_ORCH_MOCK_OPTIONS:JSON.stringify({ cwd }),
  });
  const { resolveBrokerSocketPath } = await import(pathToFileURL(script("broker")));
  const { brokerRequest, callToolViaBroker } = await import(pathToFileURL(script("broker-client")));
  const socket = resolveBrokerSocketPath();
  try {
    const url = new URL(run("monitor-cli", ["--url"]).trim());
    assert.equal(url.hostname, "127.0.0.1");
    assert.match(await (await fetch(url)).text(), /开发流程/);
    for (const name of ["app.js", "style.css"]) assert.equal((await fetch(new URL(name, url))).status, 200);
    const headers = { Authorization:"Bearer " + url.hash.slice(1) };
    assert.equal((await (await fetch(new URL("models", url), { headers })).json()).length, 2);
    const conversation_id = "package-check";
    const { body, isError } = await callToolViaBroker(socket, "codex_turn", { cwd, conversation_id, prompt:"package test", async:true });
    assert.equal(isError, false, JSON.stringify(body));
    const result = JSON.parse(run("wait-job", ["--data-dir", data, "--conversation", conversation_id, "--job", body.job_id]));
    assert.equal(result.status, "completed");
    assert.equal(result.job_id, body.job_id);
    console.log("PASS x64 GUI executable, loader, extracted resources, shared Broker, mock Codex and wait-job on " + process.platform);
  } finally {
    await brokerRequest(socket, "broker/shutdown", {}, 1500).catch(() => {});
  }
} finally {
  rmSync(dir, { recursive:true, force:true, maxRetries:3 });
}
