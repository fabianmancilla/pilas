import { openUrl } from "@tauri-apps/plugin-opener";
import { notify } from "./toast";

/** Abre una liga en el navegador; si no se pudo, lo dice. */
export const openLink = (url: string) => void openUrl(url).catch((e) => notify(`No se pudo abrir ${url}: ${e}`, { tone: "error" }));
