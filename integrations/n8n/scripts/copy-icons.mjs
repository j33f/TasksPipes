// Copies the icons next to the compiled nodes and credentials (n8n loads them from dist).
import { cpSync, readdirSync } from "node:fs";
import { join } from "node:path";

for (const dir of ["credentials", "nodes/TasksPipes", "nodes/TasksPipesTrigger"]) {
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".svg"))) cpSync(join(dir, f), join("dist", dir, f));
}
