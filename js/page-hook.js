// Firefox only. Runs in the page's own world while an API recording is on, and
// reports console errors, uncaught exceptions and WebSocket traffic to
// page-bridge.js. Every wrapped function still calls the original.
(() => {
  const PORT_EVENT = "__flow_recorder_port__"; // must match page-bridge.js
  const READY_EVENT = "__flow_recorder_ready__";
  const MAX_TEXT = 10_000;

  const channel = new MessageChannel();
  const post = MessagePort.prototype.postMessage.bind(channel.port1);
  let active = true;
  let installed = false;
  channel.port1.onmessage = ({ data }) => {
    active = data?.active === true;
  };

  const report = (kind, data) => {
    if (active) post({ kind, data });
  };

  // The bridge accepts one port per page, so a second injection stays unhooked.
  function offerPort() {
    if (installed) return;
    const offer = new MessageEvent(PORT_EVENT, { ports: [channel.port2], cancelable: true });
    if (document.dispatchEvent(offer)) return;
    installed = true;
    document.removeEventListener(READY_EVENT, offerPort);
    hookConsole();
    hookWebSocket();
  }
  document.addEventListener(READY_EVENT, offerPort);
  offerPort();

  // Firefox stack lines look like "fn@https://site/app.js:10:5" (1-based).
  // This script's own frames show up as "<anonymous code>".
  function parseStack(stack) {
    return String(stack || "")
      .split("\n")
      .map((line) => /^(.*?)@(.*):(\d+):(\d+)$/.exec(line))
      .filter((m) => m && m[2] !== "<anonymous code>" && !m[2].startsWith("moz-extension:"))
      .slice(0, 10)
      .map(([, functionName, url, line, column]) => ({
        functionName,
        url,
        lineNumber: line - 1,
        columnNumber: column - 1,
      }));
  }

  // Objects are summarised, not serialised, as in Chrome's console events.
  function describe(value) {
    try {
      if (typeof value === "string") return value;
      if (value instanceof Error) return `${value.name}: ${value.message}`;
      if (Array.isArray(value)) return `Array(${value.length})`;
      if (typeof value === "object" && value) return value.constructor?.name || "Object";
      return String(value);
    } catch {
      return "[unreadable]";
    }
  }

  function hookConsole() {
    for (const type of ["error", "warn", "assert"]) {
      const native = console[type];
      console[type] = function (...args) {
        if (type !== "assert" || !args[0]) {
          const shown = type === "assert" ? args.slice(1) : args;
          report("console", {
            type,
            message: shown.map(describe).join(" ").slice(0, MAX_TEXT),
            frames: parseStack(new Error().stack),
          });
        }
        return Reflect.apply(native, this, args);
      };
    }
    window.addEventListener("error", (e) => {
      if (!(e instanceof ErrorEvent)) return;
      report("exception", {
        message: e.error instanceof Error ? describe(e.error) : e.message,
        url: e.filename,
        lineNumber: e.lineno - 1,
        columnNumber: e.colno - 1,
        frames: parseStack(e.error?.stack),
      });
    });
    window.addEventListener("unhandledrejection", (e) => {
      const stack = parseStack(e.reason?.stack);
      report("exception", { message: `Uncaught (in promise) ${describe(e.reason)}`, ...stack[0], frames: stack });
    });
  }

  function hookWebSocket() {
    const Native = window.WebSocket;
    const ids = new WeakMap();
    const prefix = Math.random().toString(36).slice(2);
    let count = 0;
    const payload = (data) => (typeof data === "string" ? { text: data.slice(0, MAX_TEXT) } : {});

    const nativeSend = Native.prototype.send;
    Native.prototype.send = function (data) {
      const result = Reflect.apply(nativeSend, this, [data]);
      if (ids.has(this)) report("ws-sent", { id: ids.get(this), ...payload(data) });
      return result;
    };

    window.WebSocket = new Proxy(Native, {
      construct(target, args, newTarget) {
        const socket = Reflect.construct(target, args, newTarget);
        const id = `${prefix}-${++count}`;
        ids.set(socket, id);
        report("ws-created", { id, url: socket.url });
        socket.addEventListener("open", () => report("ws-open", { id, url: socket.url }));
        socket.addEventListener("message", (e) => report("ws-received", { id, ...payload(e.data) }));
        socket.addEventListener("error", () => report("ws-error", { id }));
        socket.addEventListener("close", () => report("ws-closed", { id }));
        return socket;
      },
    });
    Native.prototype.constructor = window.WebSocket;
  }
})();
