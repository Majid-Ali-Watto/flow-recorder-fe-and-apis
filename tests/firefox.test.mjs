// End-to-end test for the Firefox package (dist/firefox), driven over Marionette.
//   node scripts/package.mjs
//   FIREFOX_PATH=/path/to/firefox node --test tests/firefox.test.mjs
// Skips without FIREFOX_PATH. Snap Firefox can't read the temporary profile; get a
// plain build with: npx @puppeteer/browsers install firefox@stable
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startServer } from "./fixtures/server.mjs";

const EXT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist", "firefox");
const FIREFOX = process.env.FIREFOX_PATH;
const ADDON_ID = "flow-recorder@majidev.netlify.app";
const UUID = "11111111-2222-4333-8444-555555555555";
const ORIGIN = `moz-extension://${UUID}`;
const R = "[REDACTED]";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Minimal Marionette client ────────────────────────────────────────────────
class Marionette {
  constructor(socket) {
    this.socket = socket;
    this.id = 0;
    this.pending = new Map();
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const colon = buf.indexOf(":");
        const end = colon + 1 + Number(buf.subarray(0, colon));
        if (colon < 0 || buf.length < end) return;
        const msg = JSON.parse(buf.subarray(colon + 1, end));
        buf = buf.subarray(end);
        if (!Array.isArray(msg)) continue; // greeting
        const { res, rej } = this.pending.get(msg[1]);
        msg[2] ? rej(new Error(msg[2].message)) : res(msg[3]);
      }
    });
  }
  send(name, params = {}) {
    const id = ++this.id;
    const body = JSON.stringify([0, id, name, params]);
    this.socket.write(`${Buffer.byteLength(body)}:${body}`);
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
}

let firefox, client, srv, profile, ctl, page;
let apiFlow = [];
let feFlow = [];

const use = (handle) => client.send("WebDriver:SwitchToWindow", { handle });
async function evaluate(handle, fn, ...args) {
  await use(handle);
  const { value } = await client.send("WebDriver:ExecuteAsyncScript", {
    script: `const done = arguments[arguments.length - 1];
      Promise.resolve((${fn})(...[...arguments].slice(0, -1))).then((v) => done({ v }), (e) => done({ e: String(e) }));`,
    args,
    scriptTimeout: 15_000,
    sandbox: null,
  });
  if (value.e) throw new Error(value.e);
  return value.v;
}
async function newTab(url) {
  const { handle } = await client.send("WebDriver:NewWindow", { type: "tab" });
  await use(handle);
  if (url) await client.send("WebDriver:Navigate", { url });
  return handle;
}
// Extension pages can only be opened from the browser's own (chrome) context.
async function openExtensionPage(path) {
  const known = await client.send("WebDriver:GetWindowHandles");
  await client.send("Marionette:SetContext", { value: "chrome" });
  await client.send("WebDriver:ExecuteScript", {
    script: `const { gBrowser } = Services.wm.getMostRecentWindow("navigator:browser");
      gBrowser.selectedTab = gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });`,
    args: [`${ORIGIN}/${path}`],
  });
  await client.send("Marionette:SetContext", { value: "content" });
  await sleep(1000);
  return (await client.send("WebDriver:GetWindowHandles")).find((h) => !known.includes(h));
}
const bg = (action, extra = {}) =>
  evaluate(ctl, (message) => chrome.runtime.sendMessage(message), { action, ...extra });
async function element(selector) {
  const { value } = await client.send("WebDriver:FindElement", { using: "css selector", value: selector });
  return Object.values(value)[0];
}
const click = async (selector) => client.send("WebDriver:ElementClick", { id: await element(selector) });
const type = async (selector, text) => client.send("WebDriver:ElementSendKeys", { id: await element(selector), text });

const run = FIREFOX ? test : test.skip;

before(async () => {
  if (!FIREFOX) return;
  assert.ok(existsSync(join(EXT, "manifest.json")), "run `node scripts/package.mjs` first");
  srv = await startServer();
  profile = mkdtempSync(join(tmpdir(), "flow-recorder-ff-"));
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const prefs = {
    "marionette.port": port,
    "extensions.webextensions.uuids": JSON.stringify({ [ADDON_ID]: UUID }),
    "browser.download.folderList": 2,
    "browser.download.dir": profile,
    "browser.shell.checkDefaultBrowser": false,
    "browser.aboutwelcome.enabled": false,
    "datareporting.policy.dataSubmissionEnabled": false,
  };
  writeFileSync(
    join(profile, "user.js"),
    Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join("\n"),
  );
  firefox = spawn(FIREFOX, ["--marionette", "--headless", "--no-remote", "-profile", profile], {
    stdio: "ignore",
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: "1" },
  });
  let socket;
  for (let i = 0; i < 80 && !socket; i++) {
    socket = await new Promise((res) => {
      const s = connect(port, "127.0.0.1", () => res(s));
      s.on("error", () => res(null));
    });
    if (!socket) await sleep(250);
  }
  client = new Marionette(socket);
  await client.send("WebDriver:NewSession");
  await client.send("Addon:Install", { path: EXT, temporary: true });
  ctl = await openExtensionPage("html/options.html");
});

after(async () => {
  if (firefox && firefox.exitCode === null) {
    const exited = new Promise((r) => firefox.once("exit", r));
    firefox.kill();
    await exited;
  }
  srv?.sockets.forEach((s) => s.destroy());
  srv?.server.closeAllConnections();
  srv?.server.close();
  if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

run("records API, console, WebSocket, SSE and FE steps with masking", { timeout: 60_000 }, async () => {
  await evaluate(ctl, (hostAllowList) =>
    chrome.storage.local.set({
      includeReqHeaders: true, includeResHeaders: true, maskSecrets: true, customMaskKeys: "fullname",
      hostAllowList, captureConsole: true, captureWebSockets: true, keepHistory: true,
    }), `127.0.0.1:${srv.port}`);
  const other = await newTab(`http://127.0.0.1:${srv.port}/`);
  page = await newTab(`http://127.0.0.1:${srv.port}/`);
  const tabId = await evaluate(ctl, async () => {
    const tabs = await chrome.tabs.query({ url: "http://127.0.0.1/*" });
    return tabs.at(-1).id;
  });
  assert.deepEqual(await bg("START_API", { tabId }), { ok: true });
  await use(page);
  assert.equal((await bg("START_FE", { tabId })).warning, undefined, "content script reached");

  // The hooks must work in the already open page and after a reload.
  await use(page);
  await click("#err");
  await sleep(300);
  await client.send("WebDriver:Refresh");
  await sleep(700);
  await click("#go");
  await sleep(900);
  await click("#ws");
  await click("#sse");
  await sleep(900);
  await click("#err");
  await type("#email", "jane@example.com");
  await type("#pw", "hunter2");
  await type("#fullname", "Jane Doe");
  await click("#remember");
  await evaluate(page, async () => {
    await fetch("/old");
    await fetch("/missing");
    await fetch("http://127.0.0.1:1/refused").catch(() => {});
    console.warn("boom-warning");
  });
  await evaluate(other, () => { console.error("other-tab"); return fetch("/data.json?tab=other").then(() => {}); });
  await use(page);
  await click("#spa");
  await sleep(2500);

  assert.equal((await bg("STOP_API")).ok, true);
  assert.equal((await bg("STOP_FE")).ok, true);
  apiFlow = (await bg("GET_API_FLOW")).flow;
  feFlow = (await bg("GET_FE_FLOW")).flow;
  const api = (part) => apiFlow.find((e) => e.type === "API" && e.request.url.includes(part));

  // ── HTTP ──
  const data = api("access_token=");
  assert.ok(data.request.url.includes("access_token=%5BREDACTED%5D"), data.request.url);
  assert.equal(data.request.headers.Authorization ?? data.request.headers.authorization, R);
  assert.equal(JSON.parse(data.responseBody).token, R);
  assert.equal(data.response.status, 200);
  assert.equal(data.response.mimeType, "application/json");
  assert.equal(data.response.protocol, "http/1.1");
  assert.equal(data.response.remoteAddress, `127.0.0.1:${srv.port}`);
  assert.ok(data.timing.wait >= 0 && data.durationMs >= 0);
  assert.ok(data.transferSize > 0 && data.responseSize > 0);
  assert.equal(data.page.url, `http://127.0.0.1:${srv.port}/`);
  const login = api("/login");
  assert.equal(JSON.parse(login.request.postData).password, R);
  assert.equal(JSON.parse(login.responseBody).session_id, R);
  assert.equal(login.response.status, 201);
  assert.ok(!apiFlow.some((e) => e.request?.url.includes("localhost")), "host allow-list excludes other hosts");
  assert.ok(!api("tab=other") && !apiFlow.some((e) => e.message === "other-tab"), "other tabs are not recorded");
  const redirect = api("/old");
  assert.equal(redirect.response.status, 302);
  assert.ok(redirect.redirectedTo.endsWith("/data.json?moved=1"));
  assert.equal(api("moved=1").response.status, 200);
  assert.equal(api("/missing").response.status, 404);
  assert.equal(api("/missing").responseBody, "not found");

  // ── Console ──
  const logs = apiFlow.filter((e) => e.type === "CONSOLE");
  const errors = logs.filter((e) => e.source === "console.error" && e.message.includes("boom-console"));
  assert.equal(errors.length, 2, "once in the open page, once after the reload");
  assert.match(errors[0].location, /\/app\.js:\d+:\d+$/);
  assert.equal(logs.filter((e) => e.source === "exception" && e.message.includes("boom-exception")).length, 2);
  assert.ok(logs.some((e) => e.source === "console.warn" && e.message === "boom-warning"));

  // ── WebSocket ──
  const ws = apiFlow.find((e) => e.type === "WEBSOCKET");
  assert.equal(ws.response.status, 101);
  assert.equal(JSON.parse(ws.frames.find((f) => f.dir === "received").data).token, R);
  assert.equal(JSON.parse(ws.frames.find((f) => f.dir === "sent").data).token, R);

  // ── SSE ──
  const sse = apiFlow.find((e) => e.stream === "sse");
  assert.equal(sse.sseEvents.length, 2);
  assert.equal(JSON.parse(sse.sseEvents[0].data).token, R);
  assert.equal(sse.sseEvents[1].event, "tick");

  // ── FE ──
  const valueOf = (sel) =>
    feFlow.findLast((e) => ["INPUT_FINAL", "CHANGE"].includes(e.event) && e.target?.selector === sel)?.text;
  assert.equal(valueOf("#email"), "jane@example.com");
  assert.equal(valueOf("#pw"), R);
  assert.equal(valueOf("#fullname"), R);
  const go = feFlow.find((e) => e.event === "CLICK" && e.target?.testId === "load-data");
  assert.ok(go.point.vw > 0);
  assert.ok(feFlow.some((e) => e.event === "ROUTE_CHANGE" && e.route.endsWith("/spa-route")));
  assert.ok(feFlow.some((e) => e.screenshot?.startsWith("data:image/png")), "screenshots captured");
});

run("the page still works while recorded and goes quiet afterwards", async () => {
  const before = apiFlow.length;
  const result = await evaluate(page, async () => {
    console.error("after-stop");
    const ws = new WebSocket(`ws://${location.host}/ws`);
    const message = await new Promise((r) => (ws.onmessage = (e) => r(e.data)));
    return {
      message,
      isWebSocket: await new Promise((r) => {
        // Checked from a page script: the test sandbox has its own view of globals.
        window.addEventListener("message", (e) => r(e.data), { once: true });
        const script = document.createElement("script");
        script.textContent = `{ const ws = new WebSocket("ws://" + location.host + "/ws");
          postMessage(ws instanceof WebSocket && ws.constructor === WebSocket && WebSocket.OPEN === 1); }`;
        document.body.append(script);
      }),
      body: await fetch("/data.json").then((r) => r.json()),
    };
  });
  assert.match(result.message, /welcome/);
  assert.equal(result.isWebSocket, true);
  assert.ok(result.body.token);
  assert.equal((await bg("GET_API_FLOW")).flow.length, before);
});

run("a second recording works on the same page", async () => {
  const tabId = await evaluate(ctl, async () => (await chrome.tabs.query({ url: "http://127.0.0.1/*" })).at(-1).id);
  assert.deepEqual(await bg("START_API", { tabId }), { ok: true });
  await evaluate(page, async () => {
    console.error("second-run");
    await fetch("/data.json?run=2");
  });
  await sleep(500);
  await bg("STOP_API");
  const { flow } = await bg("GET_API_FLOW");
  assert.equal(flow.filter((e) => e.message === "second-run").length, 1);
  assert.ok(JSON.parse(flow.find((e) => e.request?.url.includes("run=2")).responseBody));
});

run("restricted pages give a clear error", async () => {
  await newTab("about:license");
  const tabId = await evaluate(ctl, async () => (await chrome.tabs.query({})).find((t) => t.url === "about:license").id);
  const res = await bg("START_API", { tabId });
  assert.equal(res.ok, false);
  assert.match(res.error, /Cannot record this tab/);
});

run("viewer, exports, popup and other pages work", async () => {
  const viewer = await openExtensionPage("html/viewer.html?source=live");
  const seen = await evaluate(viewer, async () => {
    const m = await import("/js/exporters.js");
    const { sessions } = await chrome.runtime.sendMessage({ action: "GET_SESSIONS" });
    const { flow } = await chrome.runtime.sendMessage({ action: "GET_SESSION_FLOW", id: sessions.at(-1).id });
    return { entries: document.querySelectorAll(".entry").length, sessions: sessions.length, pw: m.toPlaywright(flow), har: m.toHar(flow).log.entries.length };
  });
  assert.ok(seen.entries > 0);
  assert.equal(seen.sessions, 2);
  assert.match(seen.pw, /getByTestId\("load-data"\)\.click\(\)/);
  assert.ok(seen.har >= 3);
  const popup = await openExtensionPage("html/popup.html");
  assert.equal(await evaluate(popup, () => document.getElementById("statusText").textContent), "Idle");
  const downloaded = await evaluate(popup, async () => {
    const { exportAndDownload } = await import("/js/utils.js");
    return exportAndDownload("flow-recorder-test.json", "GET_API_FLOW");
  });
  assert.equal(downloaded, true);
  const recorder = await openExtensionPage("html/recorder.html");
  assert.ok((await evaluate(recorder, () => document.getElementById("tabSelect").options.length)) >= 2);
});

run("a screen video is saved", async () => {
  const recorder = await openExtensionPage("html/recorder.html");
  await use(recorder);
  // Headless Firefox has no screen: share a moving canvas, video only like the real prompt.
  const state = await evaluate(recorder, async () => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    setInterval(() => { ctx.fillStyle = `hsl(${Date.now() % 360} 80% 50%)`; ctx.fillRect(0, 0, 300, 150); }, 50);
    navigator.mediaDevices.getDisplayMedia = async () => canvas.captureStream(20);
    document.getElementById("tabSelect").value = "";
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.getElementById("start").click();
    await wait(2000);
    const during = document.getElementById("recState").textContent;
    document.getElementById("stop").click();
    await wait(1500);
    return [during, document.getElementById("recState").textContent];
  });
  assert.deepEqual(state, ["Recording", "Ready to record"]);
  const video = readdirSync(profile).find((name) => name.endsWith(".webm"));
  assert.ok(video && statSync(join(profile, video)).size > 1000, "video file saved");
});
