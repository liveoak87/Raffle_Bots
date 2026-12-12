import { createHash } from "node:crypto";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";

// Deliver the entire wheel on the first navigation, even on a cold WebView.
// Pin the first-party scripts in the CSP, without allowing arbitrary inline JS.
const read = (name) =>
  readFileSync(new URL("./public/" + name, import.meta.url), "utf8").replaceAll("\r\n", "\n");
let page = read("index.html").replace(
  '<link rel="stylesheet" href="/style.css" />',
  () => "<style>" + read("style.css") + "</style>",
);
const hashes = [];
for (const file of ["launch.js", "spin.js", "nameEntry.js", "app.js"]) {
  const code = read(file);
  const tag = '<script src="/' + file + '"></script>';
  if (!page.includes(tag) || /<\/script/i.test(code)) throw new Error("Cannot inline " + file);
  page = page.replace(tag, () => "<script>" + code + "</script>");
  hashes.push("'sha256-" + createHash("sha256").update(code).digest("base64") + "'");
}
const headers = read("_headers").replace("script-src 'self'", "script-src " + hashes.join(" "));
const out = new URL("./dist/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("index.html", out), page);
writeFileSync(new URL("_headers", out), headers);
