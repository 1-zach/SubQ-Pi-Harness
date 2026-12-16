// Shared CLI tail for the generated docs (roster, presets): write the file, or
// with --check exit 1 when it is stale. One behaviour, one place.
import fs from "node:fs";

export function syncDoc({ file, text, check, label }) {
  if (check) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (current !== text) {
      console.error(`${label} is stale; regenerate it`);
      return 1;
    }
    console.log(`${label} is current`);
    return 0;
  }
  fs.writeFileSync(file, text);
  console.log(`wrote ${label}`);
  return 0;
}
