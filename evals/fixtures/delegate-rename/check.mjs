import fs from "node:fs";
const files = fs.readdirSync("data").map((f) => `data/${f}`);
const bad = files.filter((f) => fs.readFileSync(f, "utf8").includes("OLD"));
if (bad.length) { console.error(`still OLD in ${bad.length} file(s)`); process.exit(1); }
if (!files.every((f) => fs.readFileSync(f, "utf8").includes("NEW"))) { console.error("missing NEW"); process.exit(1); }
console.log("ok");
