// ==========================================================
// FLOW RECORDER - FIREFOX CAPTURE
// Firefox has no chrome.debugger. This offers the same small surface
// (attach, detach, sendCommand, onEvent, onDetach) and emits the same DevTools
// events, so background.js records identically in both browsers.
//   - HTTP and SSE:           webRequest + StreamFilter
//   - console and WebSockets: page-hook.js (page world) via page-bridge.js
// ==========================================================

const MAX_BODY_BYTES = 4_000_000; // memory cap; background.js trims the text further
const BODY_WAIT_MS = 5000;
const STATE_KEY = "firefoxCaptureTab";
const ALL_URLS = "<all_urls>";
const HOOK_SCRIPTS = [
  { id: "fr-bridge", js: ["js/page-bridge.js"], world: "ISOLATED" },
  { id: "fr-hook", js: ["js/page-hook.js"], world: "MAIN" },
];
const RESOURCE_TYPES = {
  main_frame: "Document",
  sub_frame: "Document",
  xmlhttprequest: "XHR",
  script: "Script",
  stylesheet: "Stylesheet",
  image: "Image",
  imageset: "Image",
  font: "Font",
  media: "Media",
  ping: "Ping",
  beacon: "Ping",
};

// ── Pure helpers (unit-tested) ───────────────────────────────────────────────

// Incremental text/event-stream parser: feed it text chunks of any size.
export function createSseParser(onEvent) {
  let buffer = "";
  return (chunk) => {
    buffer += chunk;
    // A trailing CR may be half of a CRLF; wait for the next chunk.
    const held = buffer.endsWith("\r") ? "\r" : "";
    const blocks = buffer.slice(0, buffer.length - held.length).replace(/\r\n?/g, "\n").split("\n\n");
    buffer = blocks.pop() + held;
    for (const block of blocks) {
      const event = { eventName: "message", eventId: "", data: [] };
      for (const line of block.split("\n")) {
        const [, field, value = ""] = /^([^:]*)(?:: ?(.*))?$/.exec(line) || [];
        if (field === "data") event.data.push(value);
        else if (field === "event") event.eventName = value;
        else if (field === "id") event.eventId = value;
      }
      if (event.data.length) onEvent({ ...event, data: event.data.join("\n") });
    }
  };
}

export function headersToObject(headers) {
  const out = {};
  for (const { name, value = "" } of headers || []) {
    const sep = name.toLowerCase() === "set-cookie" ? "\n" : ", ";
    out[name] = name in out ? `${out[name]}${sep}${value}` : value;
  }
  return out;
}

export function requestBodyToText(body) {
  if (body?.formData) {
    const pairs = Object.entries(body.formData).flatMap(([k, values]) => values.map((v) => [k, v]));
    return new URLSearchParams(pairs).toString();
  }
  const parts = (body?.raw || []).filter((p) => p.bytes);
  if (!parts.length) return null;
  const decoder = new TextDecoder();
  return parts.map((p) => decoder.decode(p.bytes, { stream: true })).join("") + decoder.decode();
}

function protocolOf(statusLine) {
  const version = /^HTTP\/(\S+)/i.exec(statusLine || "")?.[1];
  if (!version) return null;
  return { "2": "h2", "2.0": "h2", "3": "h3", "3.0": "h3" }[version] || `http/${version}`;
}

function toBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function decodeBody(rec) {
  const bytes = new Uint8Array(rec.bytes);
  let offset = 0;
  for (const chunk of rec.chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (rec.mimeType && !/json|text|xml|javascript|urlencoded/i.test(rec.mimeType)) {
    return { body: toBase64(bytes), base64Encoded: true, size: rec.totalBytes };
  }
  let decoder;
  try {
    decoder = new TextDecoder(rec.charset || "utf-8");
  } catch {
    decoder = new TextDecoder();
  }
  return { body: decoder.decode(bytes), base64Encoded: false, size: rec.totalBytes };
}

const text = (v, max) => String(v ?? "").slice(0, max);
const int = (v) => (Number.isFinite(v) ? v : 0);
const frames = (list) =>
  (Array.isArray(list) ? list : []).slice(0, 10).map((f) => ({
    functionName: text(f?.functionName, 200),
    url: text(f?.url, 2048),
    lineNumber: int(f?.lineNumber),
    columnNumber: int(f?.columnNumber),
  }));

// ── Adapter ──────────────────────────────────────────────────────────────────

// wants(url, resourceType): whether background.js would record this request.
export function createFirefoxDebugger({ wants }) {
  let activeTab = null;
  let listener = null;
  const requests = new Map(); // webRequest requestId -> state
  const sockets = new Map(); // socket id -> frameId
  const socketHeaders = new Map(); // WebSocket URL -> handshake response headers

  const emit = (method, params) => listener?.({ tabId: activeTab }, method, params);

  // ── HTTP ──────────────────────────────────────────────────────────────────
  function onBeforeRequest(d) {
    if (d.type === "websocket" || d.type === "speculative") return;
    const type = RESOURCE_TYPES[d.type] || "Other";
    const wanted = wants(d.url, type);
    const redirect = requests.get(d.requestId)?.redirect;
    if (!wanted && !redirect && type !== "Document") return;
    requests.set(d.requestId, {
      type,
      wanted,
      redirect,
      url: d.url,
      method: d.method,
      documentURL: d.type === "main_frame" ? d.url : d.documentUrl || d.originUrl || null,
      startedAt: d.timeStamp,
      postData: requestBodyToText(d.requestBody),
      chunks: [],
      bytes: 0,
      totalBytes: 0,
    });
  }

  // Headers arrive after onBeforeRequest, so the "sent" event waits for them.
  function reportSent(d) {
    const rec = requests.get(d.requestId);
    if (!rec || rec.sent) return rec;
    rec.sent = true;
    rec.sentAt = d.timeStamp;
    emit("Network.requestWillBeSent", {
      requestId: d.requestId,
      type: rec.type,
      documentURL: rec.documentURL,
      timestamp: rec.startedAt / 1000,
      redirectResponse: rec.redirect,
      request: {
        url: rec.url,
        method: rec.method,
        postData: rec.postData,
        headers: headersToObject(d.requestHeaders),
      },
    });
    if (!rec.wanted) requests.delete(d.requestId);
    return rec;
  }

  function onHeadersReceived(d) {
    if (d.type === "websocket") {
      socketHeaders.set(d.url, headersToObject(d.responseHeaders));
      return;
    }
    const rec = reportSent(d);
    if (!rec?.wanted) return;
    rec.headersAt = d.timeStamp;
    const header = (name) => d.responseHeaders?.find((h) => h.name.toLowerCase() === name)?.value;
    const contentType = header("content-type") || "";
    // webRequest reports no size for filtered responses. Compressed bodies are
    // seen decompressed, so without a Content-Length their size is unknown.
    rec.transferSize = () =>
      Number(header("content-length")) || (header("content-encoding") ? null : rec.totalBytes);
    rec.mimeType = contentType.split(";")[0].trim().toLowerCase() || null;
    rec.charset = /charset="?([^";]+)/i.exec(contentType)?.[1];
    const redirecting = d.statusCode >= 300 && d.statusCode < 400;
    if (!redirecting && d.method !== "HEAD") tapBody(d.requestId, rec);
  }

  // Copies the response while passing every chunk straight through to the page.
  function tapBody(requestId, rec) {
    let filter;
    try {
      filter = chrome.webRequest.filterResponseData(requestId);
    } catch {
      return; // body unavailable; the request is still recorded
    }
    rec.filter = filter;
    rec.bodyDone = new Promise((resolve) => (rec.finishBody = resolve));
    const isStream = rec.mimeType === "text/event-stream";
    const decoder = isStream ? new TextDecoder() : null;
    const parse = isStream
      ? createSseParser((event) => emit("Network.eventSourceMessageReceived", { requestId, ...event }))
      : null;
    filter.ondata = (event) => {
      filter.write(event.data);
      const chunk = new Uint8Array(event.data);
      rec.totalBytes += chunk.length;
      if (isStream) {
        parse(decoder.decode(chunk, { stream: true }));
      } else if (rec.bytes < MAX_BODY_BYTES) {
        const kept = chunk.slice(0, MAX_BODY_BYTES - rec.bytes);
        rec.chunks.push(kept);
        rec.bytes += kept.length;
      }
    };
    filter.onstop = () => {
      filter.close();
      rec.finishBody();
    };
    filter.onerror = () => rec.finishBody();
  }

  function responseOf(d, rec) {
    const url = new URL(d.url);
    return {
      status: d.statusCode,
      headers: headersToObject(d.responseHeaders),
      mimeType: rec.mimeType || null,
      protocol: protocolOf(d.statusLine),
      remoteIPAddress: d.ip || null,
      remotePort: url.port || (url.protocol === "https:" ? 443 : 80),
      fromDiskCache: !!d.fromCache,
      // webRequest has no DNS/connect phases: they are part of the wait time.
      timing: {
        requestTime: rec.sentAt / 1000,
        dnsStart: -1,
        dnsEnd: -1,
        connectStart: -1,
        connectEnd: -1,
        sslStart: -1,
        sslEnd: -1,
        sendStart: 0,
        sendEnd: 0,
        receiveHeadersEnd: Math.max(0, (rec.headersAt ?? d.timeStamp) - rec.sentAt),
      },
    };
  }

  function onBeforeRedirect(d) {
    const rec = reportSent(d);
    if (rec?.wanted) rec.redirect = responseOf(d, rec);
  }

  function onResponseStarted(d) {
    const rec = reportSent(d);
    if (rec?.wanted) emit("Network.responseReceived", { requestId: d.requestId, response: responseOf(d, rec) });
  }

  async function onCompleted(d) {
    const rec = requests.get(d.requestId);
    if (!rec) return;
    await bodyRead(rec);
    emit("Network.loadingFinished", {
      requestId: d.requestId,
      timestamp: d.timeStamp / 1000,
      encodedDataLength: d.fromCache ? 0 : (rec.transferSize?.() ?? null),
    });
    // Kept briefly so background.js can ask for the body.
    setTimeout(() => requests.get(d.requestId) === rec && requests.delete(d.requestId), BODY_WAIT_MS * 2);
  }

  function onErrorOccurred(d) {
    const rec = reportSent(d);
    if (!rec) return;
    requests.delete(d.requestId);
    emit("Network.loadingFailed", {
      requestId: d.requestId,
      timestamp: d.timeStamp / 1000,
      canceled: d.error === "NS_BINDING_ABORTED",
      errorText: d.error,
    });
  }

  const webRequestListeners = [
    ["onBeforeRequest", onBeforeRequest, ["requestBody"]],
    ["onSendHeaders", reportSent, ["requestHeaders"]],
    // Blocking, because filterResponseData only works from a blocking listener.
    ["onHeadersReceived", onHeadersReceived, ["blocking", "responseHeaders"]],
    ["onBeforeRedirect", onBeforeRedirect, ["responseHeaders"]],
    ["onResponseStarted", onResponseStarted, ["responseHeaders"]],
    ["onCompleted", onCompleted],
    ["onErrorOccurred", onErrorOccurred],
  ];

  const bodyRead = (rec) =>
    Promise.race([rec.bodyDone, new Promise((r) => setTimeout(r, BODY_WAIT_MS))]);

  async function getResponseBody(requestId) {
    const rec = requests.get(requestId);
    if (!rec?.filter) throw new Error("No response body available");
    requests.delete(requestId);
    return decodeBody(rec);
  }

  // ── Console and WebSockets (reported by page-hook.js) ─────────────────────
  function closeSockets(frameId) {
    for (const [requestId, owner] of sockets) {
      if (frameId !== 0 && owner !== frameId) continue;
      sockets.delete(requestId);
      emit("Network.webSocketClosed", { requestId });
    }
  }

  // Everything here comes from a web page: copy known fields only.
  function onPageEvent({ kind, data }, frameId) {
    const requestId = `ws:${text(data?.id, 60)}`;
    const callFrames = frames(data?.frames);
    switch (kind) {
      case "console":
        return emit("Runtime.consoleAPICalled", {
          type: data.type === "warn" ? "warning" : text(data.type, 10),
          args: [{ type: "string", value: text(data.message, 2000) }],
          stackTrace: { callFrames },
        });
      case "exception":
        return emit("Runtime.exceptionThrown", {
          exceptionDetails: {
            text: text(data.message, 2000),
            url: text(data.url, 2048),
            lineNumber: int(data.lineNumber),
            columnNumber: int(data.columnNumber),
            stackTrace: { callFrames },
          },
        });
      case "ws-created":
        sockets.set(requestId, frameId);
        return emit("Network.webSocketCreated", { requestId, url: text(data.url, 2048) });
      case "ws-open": {
        const url = text(data.url, 2048);
        const headers = socketHeaders.get(url) || null;
        socketHeaders.delete(url);
        return emit("Network.webSocketHandshakeResponseReceived", { requestId, response: { status: 101, headers } });
      }
      case "ws-sent":
      case "ws-received": {
        const binary = typeof data.text !== "string";
        return emit(kind === "ws-sent" ? "Network.webSocketFrameSent" : "Network.webSocketFrameReceived", {
          requestId,
          response: { opcode: binary ? 2 : 1, payloadData: binary ? "" : text(data.text, 10_000) },
        });
      }
      case "ws-error":
        return emit("Network.webSocketFrameError", { requestId, errorMessage: "WebSocket error" });
      case "ws-closed":
        sockets.delete(requestId);
        return emit("Network.webSocketClosed", { requestId });
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !sender.tab) return false;
    if (message?.action === "PAGE_HELLO") {
      // A new document replaced whatever was in that frame.
      if (sender.tab.id === activeTab && message.fresh) closeSockets(sender.frameId);
      chrome.storage.session.get(STATE_KEY).then((s) => sendResponse({ recording: s[STATE_KEY] === sender.tab.id }));
      return true;
    }
    if (message?.action === "PAGE_EVENT" && sender.tab.id === activeTab) onPageEvent(message, sender.frameId);
    return false;
  });

  const unregisterHooks = () =>
    chrome.scripting.unregisterContentScripts({ ids: HOOK_SCRIPTS.map((s) => s.id) }).catch(() => {});

  async function installHooks(tabId) {
    await unregisterHooks();
    // Later page loads. page-bridge.js switches itself off in other tabs.
    await chrome.scripting.registerContentScripts(
      HOOK_SCRIPTS.map((s) => ({
        ...s,
        matches: [ALL_URLS],
        runAt: "document_start",
        allFrames: true,
        persistAcrossSessions: false,
      })),
    );
    // The page that is already open.
    for (const { js, world } of HOOK_SCRIPTS) {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: js, world, injectImmediately: true });
    }
  }

  // ── chrome.debugger surface ───────────────────────────────────────────────
  async function attach({ tabId }) {
    if (activeTab !== null) throw new Error("Another tab is already being recorded");
    // Fails or injects nothing on pages extensions may not touch (about:, addons.mozilla.org…).
    const [probe] = await chrome.scripting.executeScript({ target: { tabId }, func: () => true });
    if (!probe?.result) throw new Error("Firefox does not allow extensions on this page");
    activeTab = tabId;
    try {
      for (const [event, fn, ...extra] of webRequestListeners) {
        chrome.webRequest[event].addListener(fn, { urls: [ALL_URLS], tabId }, ...extra);
      }
      await chrome.storage.session.set({ [STATE_KEY]: tabId });
    } catch (err) {
      await detach({ tabId });
      throw err;
    }
    await installHooks(tabId).catch((err) => console.warn("Page hooks unavailable:", err));
  }

  async function detach({ tabId }) {
    if (tabId !== activeTab) return;
    activeTab = null;
    for (const [event, fn] of webRequestListeners) chrome.webRequest[event].removeListener(fn);
    for (const rec of requests.values()) {
      try {
        rec.filter?.disconnect(); // hand open streams back to the page
      } catch {
        // already closed
      }
      rec.finishBody?.();
    }
    requests.clear();
    sockets.clear();
    socketHeaders.clear();
    await chrome.storage.session.remove(STATE_KEY);
    await unregisterHooks();
    await chrome.tabs.sendMessage(tabId, { action: "PAGE_STOP" }).catch(() => {});
  }

  async function sendCommand({ tabId }, method, params) {
    if (method === "Network.enable" && tabId !== activeTab) {
      // Background page restarted mid-recording: pick the tab up again.
      const stored = (await chrome.storage.session.get(STATE_KEY))[STATE_KEY];
      if (stored !== tabId) throw new Error("Not attached");
      await attach({ tabId });
    }
    if (method === "Network.getResponseBody") return getResponseBody(params.requestId);
    return {};
  }

  return {
    attach,
    detach,
    sendCommand,
    onEvent: { addListener: (fn) => (listener = fn) },
    onDetach: { addListener: () => {} }, // no debugging banner to cancel in Firefox
  };
}
