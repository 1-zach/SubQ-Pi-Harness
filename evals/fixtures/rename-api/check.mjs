// Passes when fetchUserRecord is gone everywhere, loadUser exists, and behaviour is unchanged.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
const files = fs.readdirSync("src").map((f) => path.join("src", f));
const left = files.filter((f) => fs.readFileSync(f, "utf8").includes("fetchUserRecord"));
if (left.length) { console.error(`still referenced in: ${left.join(", ")}`); process.exit(1); }
const client = await import(pathToFileURL(path.resolve("src/client.js")).href);
if (typeof client.loadUser !== "function") { console.error("loadUser not exported"); process.exit(1); }
for (let i = 1; i <= 6; i++) {
  const m = await import(pathToFileURL(path.resolve(`src/feature${i}.js`)).href);
  if (m[`feature${i}`](10) !== `USER-${10 + i}`) { console.error(`feature${i} changed behaviour`); process.exit(1); }
}
console.log("ok");
