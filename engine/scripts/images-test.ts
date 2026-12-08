// node engine/scripts/images-test.ts
import { stripOldImages } from "../lib/images.ts";
const img = { type: "image", data: "AAA", mimeType: "image/png" };
const msgs = [
  { role: "user", content: [{ type: "text", text: "mira" }, img] },
  { role: "toolResult", content: [{ type: "text", text: "1" }, img] },
  { role: "assistant", content: [{ type: "text", text: "ok" }] },
  { role: "toolResult", content: [img] },
  { role: "toolResult", content: [{ type: "text", text: "3" }, img] },
  { role: "toolResult", content: [img, { type: "text", text: "4" }] },
];
const { messages, stripped } = stripOldImages(msgs as any[], 2);
const has = (m: any) => m.content.some((b: any) => b.type === "image");
const ok = stripped === 2 && has(messages[0]) && !has(messages[1]) && !has(messages[3]) && has(messages[4]) && has(messages[5]) && has(msgs[1] as any);
console.log(ok ? "ok: quedan la del usuario y las 2 últimas; el original no se modifica" : `FALLA ${stripped} ${JSON.stringify(messages.map(has))}`);
process.exit(ok ? 0 : 1);
