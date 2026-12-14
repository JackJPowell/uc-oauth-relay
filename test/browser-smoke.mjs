/** Browser QA against the local Worker. No request is sent to a real Remote. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

const { url, integration_name: suppliedName = "Your integration" } = JSON.parse(await readFile("/tmp/uc-oauth-preview.json", "utf8"));
const browser = spawn("/usr/bin/google-chrome", ["--headless", "--no-sandbox", "--disable-gpu", "--disable-background-networking",
  "--disable-dev-shm-usage", "--no-first-run", "--remote-debugging-port=19333", `--user-data-dir=/tmp/uc-oauth-browser-qa-${process.pid}`, "about:blank"], { stdio: "ignore" });
let ws;
try {
  let targets;
  for (let i = 0; i < 60; i++) {
    try { targets = await (await fetch("http://127.0.0.1:19333/json/list")).json(); if (targets.length) break; } catch {}
    await delay(100);
  }
  assert.ok(targets?.length, "Chrome debugging endpoint did not start");
  ws = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let sequence = 0;
  const pending = new Map();
  let navigation;
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++sequence; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }));
  });
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const handler = pending.get(message.id); pending.delete(message.id);
      if (message.error) handler.reject(new Error(JSON.stringify(message.error))); else handler.resolve(message.result);
    } else if (message.method === "Fetch.requestPaused") {
      navigation?.(message.params.request.url);
      send("Fetch.failRequest", { requestId: message.params.requestId, errorReason: "Aborted" });
    }
  };
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  await send("Page.enable");
  const hideName = process.argv.includes("--missing-label");
  if (hideName) {
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `
      const originalFetch = window.fetch;
      window.fetch = async (...args) => {
        const response = await originalFetch(...args);
        if (String(args[0]).includes("/v1/sessions/info")) {
          const data = await response.json();
          delete data.integration_name;
          return new Response(JSON.stringify(data), {status: response.status, headers: response.headers});
        }
        return response;
      };
    ` });
  }
  await send("Page.navigate", { url });
  let ready = false;
  for (let i = 0; i < 70; i++) {
    ready = await evaluate('document.getElementById("remote-address")?.disabled === false');
    if (ready) break; await delay(100);
  }
  assert.equal(ready, true, "A valid callback must enable the address field");
  assert.equal(await evaluate('document.getElementById("integration-label").textContent'), (hideName ? "Your integration" : suppliedName).toUpperCase());
  assert.equal(await evaluate('document.getElementById("connect-button").disabled'), true);
  await evaluate('document.getElementById("remote-address").value="javascript://alert(1)"; document.getElementById("remote-address").dispatchEvent(new Event("input")); document.getElementById("remote-address").dispatchEvent(new Event("blur"));');
  assert.equal(await evaluate('document.getElementById("input-error").hidden'), false);
  assert.equal(await evaluate('document.getElementById("connect-button").disabled'), true);
  await evaluate('document.getElementById("remote-address").value="http://192.168.1.50"; document.getElementById("remote-address").dispatchEvent(new Event("input"));');
  assert.equal(await evaluate('document.getElementById("connect-button").disabled'), false);
  assert.equal(await evaluate('document.getElementById("destination-text").textContent'), "http://192.168.1.50:41327/oauth/callback");
  for (const [name, width, height, dark] of [["desktop", 1280, 1120, false], ["mobile", 390, 1050, false], ["dark", 1280, 1120, true]]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 500 });
    await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }] });
    await delay(80);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'), true, `${name}: no horizontal overflow`);
    const screenshot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    await writeFile(`/tmp/uc-oauth-relay-${name}.png`, Buffer.from(screenshot.data, "base64"));
  }
  // Intercept the top-level navigation before it reaches the LAN.
  await send("Fetch.enable", { patterns: [{ urlPattern: "http://192.168.1.50:*/*", resourceType: "Document", requestStage: "Request" }] });
  const destination = new Promise((resolve, reject) => { navigation = resolve; setTimeout(() => reject(new Error("No handoff navigation")), 5000).unref(); });
  await evaluate('document.getElementById("connect-button").click()');
  const forwarded = new URL(await destination);
  assert.equal(forwarded.hostname, "192.168.1.50");
  assert.deepEqual([...forwarded.searchParams.keys()], ["ticket", "state"]);
  assert.equal(forwarded.href.includes("local-preview-only"), false);
  console.log("Browser QA passed: live callback metadata, invalid/valid address states, desktop/mobile/dark layouts and intercepted ticket-only handoff.");
} finally {
  ws?.close(); browser.kill("SIGTERM");
}
