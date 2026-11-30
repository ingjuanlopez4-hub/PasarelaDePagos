// Carga .env.local para procesos fuera de Next (worker, scripts, pruebas). Next lo carga por sí mismo.
import { readFileSync, existsSync } from "node:fs";

// Carga .env.local para procesos fuera de Next (worker, scripts, pruebas).
function loadDotenv() {
  for (const f of [".env.local", ".env"]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
    }
  }
}
loadDotenv();

