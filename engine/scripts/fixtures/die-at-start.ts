/**
 * Solo para pruebas (src-tauri/src/pool_real_test.rs › arranque_que_falla): hace que Pi muera al
 * arrancar, como lo hacía «database is locked» con varios procesos a la vez.
 * - PILAS_TEST_DIE_ONCE=<archivo>: muere la primera vez (crea el archivo) y luego arranca normal.
 * - PILAS_TEST_DIE_ALWAYS=1: muere siempre.
 * La carga solo el settings.json del agente de esa prueba.
 */
import { existsSync, writeFileSync } from "node:fs";

export default function () {
  const once = process.env.PILAS_TEST_DIE_ONCE;
  if (process.env.PILAS_TEST_DIE_ALWAYS === "1" || (once && !existsSync(once))) {
    if (once) writeFileSync(once, "ya morí una vez");
    console.error("prueba: Pi muere al arrancar");
    process.exit(1);
  }
}
