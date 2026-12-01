/**
 * AgentOdds app build: injects the program IDL into app.js, syntax
 * checks the bundle, and emits a self-contained dist/ directory.
 * Zero framework, zero runtime dependencies — `npm run build` must
 * pass clean before any demo.
 */
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const idlPath = path.join(here, "../target/idl/agent_odds.json");
if (!fs.existsSync(idlPath)) {
  console.error("IDL missing — run `anchor build` first");
  process.exit(1);
}
const idl = JSON.parse(fs.readFileSync(idlPath, "utf8"));
// Keep only what the app needs (accounts/events/instructions metadata).
const slim = {
  address: idl.address,
  accounts: idl.accounts,
  events: idl.events,
  instructions: idl.instructions.map((i) => ({
    name: i.name,
    discriminator: i.discriminator,
  })),
};

let js = fs.readFileSync(path.join(here, "app.js"), "utf8");
const start = js.indexOf("/*__IDL_START__*/");
const end = js.indexOf("/*__IDL_END__*/");
if (start < 0 || end < 0) throw new Error("IDL markers missing in app.js");
js =
  js.slice(0, start) +
  `const IDL = ${JSON.stringify(slim)};` +
  js.slice(end + "/*__IDL_END__*/".length);

const dist = path.join(here, "dist");
fs.mkdirSync(dist, { recursive: true });
fs.writeFileSync(path.join(dist, "app.js"), js);
fs.copyFileSync(path.join(here, "index.html"), path.join(dist, "index.html"));
fs.copyFileSync(path.join(here, "style.css"), path.join(dist, "style.css"));

// Production gate: the emitted bundle must parse.
execFileSync(process.execPath, ["--check", path.join(dist, "app.js")], {
  stdio: "inherit",
});
console.log(
  `app build OK -> dist/ (app.js ${(js.length / 1024).toFixed(1)} KB, IDL ${slim.instructions.length} instructions / ${slim.events.length} events)`
);
