// Firefox only. Passes console and WebSocket events from page-hook.js (page
// world) to the background, over a private MessagePort. Registered only while an
// API recording runs, and switches itself off in tabs that aren't recorded.
(() => {
  if (window.__flowRecorderBridge) return window.__flowRecorderBridge(false);

  const PORT_EVENT = "__flow_recorder_port__"; // must match page-hook.js
  const READY_EVENT = "__flow_recorder_ready__";
  const MAX_QUEUE = 500;
  let port = null;
  let queue = []; // events seen before the background says whether to record
  let state = "asking"; // asking | on | off

  const send = (event) =>
    chrome.runtime.sendMessage({ action: "PAGE_EVENT", kind: event.kind, data: event.data }).catch(() => {});

  function setState(next) {
    state = next;
    if (state === "on") queue.forEach(send);
    queue = [];
    port?.postMessage({ active: state !== "off" });
  }

  async function ask(fresh) {
    setState("asking");
    const res = await chrome.runtime.sendMessage({ action: "PAGE_HELLO", fresh }).catch(() => null);
    setState(res?.recording ? "on" : "off");
  }

  document.addEventListener(PORT_EVENT, (event) => {
    if (port || !event.ports?.[0]) return; // one hook per page
    event.preventDefault(); // tells the hook it was accepted
    port = event.ports[0];
    port.onmessage = ({ data }) => {
      if (state === "on") send(data);
      else if (state === "asking" && queue.length < MAX_QUEUE) queue.push(data);
    };
  });
  document.dispatchEvent(new Event(READY_EVENT));

  chrome.runtime.onMessage.addListener((message) => {
    if (message?.action === "PAGE_STOP") setState("off");
  });

  window.__flowRecorderBridge = ask;
  ask(true);
})();
