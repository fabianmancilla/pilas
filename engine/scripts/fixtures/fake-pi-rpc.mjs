// Un Pi falso (`--mode rpc`) para engine/scripts/pi-subagent-test.ts: contesta lo mínimo del protocolo, avisa que
// arrancó en FAKE_PI_LOG («tarea pid») y termina su tarea cuando existe el archivo FAKE_PI_GO/<su tarea>.
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
let task = "";
createInterface({ input: process.stdin })
  .on("line", (line) => {
    const c = JSON.parse(line);
    const ok = (data) => out({ type: "response", id: c.id, command: c.type, success: true, data });
    if (c.type === "get_last_assistant_text") return ok({ text: `hecho ${task}` });
    if (c.type === "get_session_stats") return ok({ cost: 0.01, tokens: { input: 1, output: 1, total: 2 } });
    ok({});
    if (c.type !== "prompt") return;
    task = c.message;
    appendFileSync(process.env.FAKE_PI_LOG, `${task} ${process.pid}\n`);
    // Un turno de modelo que z.ai rechazó por ritmo (engine/guard/index.ts).
    out({ type: "extension_ui_request", id: "t1", method: "input", title: "pilas:turno", placeholder: JSON.stringify({ lease: `L-${task}`, resource: "model:zai/glm-5.4", who: "x" }) });
    out({ type: "extension_ui_request", id: "t2", method: "setWidget", widgetKey: "pilas:turno", widgetLines: [JSON.stringify({ release: `L-${task}`, why: "limite" })] });
    const timer = setInterval(() => {
      if (!existsSync(join(process.env.FAKE_PI_GO, task))) return;
      clearInterval(timer);
      out({ type: "agent_settled", aborted: false });
    }, 20);
  })
  .on("close", () => process.exit(0));
