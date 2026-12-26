// Builds the store packages:  node scripts/package.mjs   (needs the `zip` command)
//   dist/chrome,  dist/flow-recorder-v<version>.zip          Chrome, Edge, Opera, Whale
//   dist/firefox, dist/flow-recorder-firefox-v<version>.zip  Firefox
// The code is the same; only the manifest and the Firefox page hooks differ.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "dist");
const FILES = ["html", "icons", "js", "styles", "LICENSE", "PRIVACY.md", "TERMS.md"];
const FIREFOX_ONLY = ["js/page-bridge.js", "js/page-hook.js"];
const chrome = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8"));

const firefox = {
  ...chrome,
  // Firefox has no "debugger" API; js/firefox-capture.js uses these instead.
  permissions: chrome.permissions.flatMap((p) =>
    p === "debugger" ? ["webRequest", "webRequestBlocking", "webRequestFilterResponse", "scripting"] : p,
  ),
  background: { scripts: [chrome.background.service_worker], type: "module" },
  browser_specific_settings: {
    gecko: {
      id: "flow-recorder@majidev.netlify.app",
      strict_min_version: "142.0",
      data_collection_permissions: { required: ["none"] },
    },
  },
};

rmSync(DIST, { recursive: true, force: true });
for (const [name, manifest, suffix] of [["chrome", chrome, ""], ["firefox", firefox, "-firefox"]]) {
  const dir = join(DIST, name);
  mkdirSync(dir, { recursive: true });
  for (const file of FILES) cpSync(join(ROOT, file), join(dir, file), { recursive: true });
  if (name === "chrome") for (const file of FIREFOX_ONLY) rmSync(join(dir, file));
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const zip = join(DIST, `flow-recorder${suffix}-v${manifest.version}.zip`);
  execFileSync("zip", ["-qr", zip, "."], { cwd: dir });
  console.log(zip);
}
