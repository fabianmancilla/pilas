/** Texto comparable en Memoria: claves de carpeta y búsqueda sin acentos ni mayúsculas. */
export const normKey = (k: string) => k.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

export const plain = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
