# Store listing

Copy for the Chrome Web Store, Microsoft Edge Add-ons, Opera Add-ons and Firefox
Add-ons (AMO). From the GitHub release (or `node scripts/package.mjs`), upload:

- Chrome, Edge, Opera: `flow-recorder-v<version>.zip`
- Firefox: `flow-recorder-firefox-v<version>.zip`

## Name

Flow Recorder

## Summary (max 132 characters)

Record API traffic, console errors, WebSockets and user interactions locally; export HAR, reports and Playwright/Cypress tests.

## Category

Developer Tools (AMO: Web Development)

## Description

Record a bug once and share every detail.

Flow Recorder captures what a page does while you use it: the API calls, console
errors, WebSocket messages and your clicks, all in one timeline.

Record:
• API requests and responses with status, bodies and a timing breakdown
• Console errors, warnings and uncaught exceptions
• WebSocket and Server-Sent Events messages
• Clicks, form changes and navigation, each with a screenshot
• Optional screen video synced with the steps

Understand:
• See which click triggered which request, and which request failed
• Waterfall view of request timing
• Compare two recordings to find what changed
• Search and filter by URL, method, status or content

Share:
• HAR for DevTools, Postman or Charles
• A self-contained HTML report
• Generated Playwright or Cypress tests
• Copy any request as cURL or fetch

Private by design: recording starts only when you press Start, only in the tab
you choose, and everything stays on your device. Passwords, tokens and auth
headers are masked by default.

Chrome, Edge and Opera show a "started debugging this browser" banner while API
recording is on. This is expected: it is how the browser lets the extension read
network traffic. Firefox needs no banner.

Source code: https://github.com/Majid-Ali-Watto/flow-recorder-fe-and-apis

## Single purpose (Chrome Web Store)

Records a browser tab's network activity and user interactions, when the user
starts a recording, so developers and testers can inspect and export them.

## Permission justification

- `debugger`: reads request and response bodies, timing, WebSocket and
  Server-Sent Events messages and console errors in the tab being recorded. No
  other extension API gives access to response bodies. It attaches only after the
  user starts an API recording, only to that tab, and detaches when it stops.
- `tabs`: finds the tab to record, lists tabs in the screen recorder, and detects
  when the recorded tab closes or changes page.
- `activeTab`: takes a screenshot of the recorded tab for each step.
- `storage`: saves settings and the current recording status on the device.
- `downloads`: saves the files the user exports.
- Host access (`<all_urls>`, `host_permissions` and the content script):
  developers record whichever site they are testing (localhost, staging,
  production), so the sites can't be known in advance, and screenshots of the
  recorded tab need host access. In tabs that aren't being recorded the content
  script stays idle and sends nothing.

## Data usage (Chrome Web Store privacy tab)

- Nothing is sent off the device. Recordings can still contain user data, so
  disclose what is handled locally: Website content, Web history (URLs of the
  recorded tab), User activity (clicks and form changes), and Authentication
  information (only if the user turns masking off and records headers).
- Certify: not sold to third parties; not used or transferred for purposes
  unrelated to the single purpose; not used for creditworthiness or lending.
- Remote code: no.
- Privacy policy URL:
  https://github.com/Majid-Ali-Watto/flow-recorder-fe-and-apis/blob/master/PRIVACY.md

## Firefox (AMO)

- Add-on ID: `flow-recorder@majidev.netlify.app` (set in `scripts/package.mjs`).
  Never change it after the first upload.
- Data collection: none (declared in the manifest; nothing leaves the device).
- Source code: not required (no minified or generated code).
- `web-ext lint` reports two expected `innerHTML` warnings: a constant icon in
  `js/theme.js` and escaped text in `js/viewer.js`.
- Permission notes for the reviewer:
  - `webRequest`, `webRequestBlocking`, `webRequestFilterResponse`: read the
    requests and response bodies of the tab being recorded. Listeners exist only
    during a recording, are limited to that tab, and pass all data through
    unchanged. `webRequestBlocking` is needed because `filterResponseData` only
    works from a blocking listener; nothing is blocked or modified.
  - `scripting`: during a recording, registers `js/page-hook.js` and
    `js/page-bridge.js` to report console errors and WebSocket messages.

## Notes for the reviewer

1. Open any website and click the Flow Recorder icon.
2. Press **Record both**, then click around the page.
3. Press **Stop all**, then **Open Flow Viewer** to see the timeline.

No account or test credentials are needed.

## Images

- Icon: `icons/icon128.png`.
- Small promo tile (Chrome Web Store, 440×280): `store/promo-440x280.png`.
- Screenshots (1280×800), in order: `store/screenshots/1-timeline.png`,
  `2-step-screenshot.png`, `3-waterfall.png`, `4-export.png`, `5-popup.png`.
