/** Íconos del sistema de diseño: SVG en línea, trazo fino, sin emoji (docs/DESIGN.md › Íconos). */
import type { ReactNode } from "react";

const PATHS = {
  home: (
    <>
      <path d="M4 11.5 12 5l8 6.5" />
      <path d="M6.5 10v9h11v-9" />
    </>
  ),
  tray: (
    <>
      <path d="M4 13h4.5l1.5 2.5h4l1.5-2.5H20" />
      <path d="M5.5 6.5h13L20 13v5.5H4V13z" />
    </>
  ),
  folder: <path d="M4 7.5V18h16V9.5h-8l-2-2z" />,
  /** Un procedimiento: un paso tras otro, hasta comprobar. */
  steps: (
    <>
      <circle cx="6" cy="5.5" r="2" />
      <path d="M6 7.5v7.5a3 3 0 0 0 3 3h2" />
      <path d="M11.5 5.5H19M10 11.5h9" />
      <path d="M14 18l2 2 4-4" />
    </>
  ),
  loop: (
    <>
      <path d="M19 12a7 7 0 0 1-12 5" />
      <path d="M5 12a7 7 0 0 1 12-5" />
      <path d="M17 3.5V7h-3.5" />
      <path d="M7 20.5V17h3.5" />
    </>
  ),
  gear: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3.5v2.2M12 18.3v2.2M3.5 12h2.2M18.3 12h2.2M6 6l1.6 1.6M16.4 16.4 18 18M6 18l1.6-1.6M16.4 7.6 18 6" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  chev: <path d="m7 10 5 5 5-5" />,
  x: <path d="m7 7 10 10M17 7 7 17" />,
  columns: (
    <>
      <rect x="4" y="5" width="16" height="14" rx="2.5" />
      <path d="M12 5v14" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  alert: (
    <>
      <path d="M12 8v5" />
      <path d="M12 16.5v.5" />
      <circle cx="12" cy="12" r="8.5" />
    </>
  ),
  eye: (
    <>
      <path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  fail: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="m9 9 6 6M15 9l-6 6" />
    </>
  ),
  open: (
    <>
      <path d="M13 5h6v6" />
      <path d="M19 5 11 13" />
      <path d="M17 14v5H5V7h5" />
    </>
  ),
  play: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M10.5 9v6l4.5-3z" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  circle: <circle cx="12" cy="12" r="7" />,
  half: (
    <>
      <circle cx="12" cy="12" r="7" />
      <path d="M12 5v14" />
    </>
  ),
  file: (
    <>
      <path d="M7 3.5h7l4 4v13H7z" />
      <path d="M14 3.5v4h4" />
    </>
  ),
  /** Mandar: sube a la conversación, que está arriba de la caja. */
  send: (
    <>
      <path d="M12 19.5V5" />
      <path d="m5.8 11.2 6.2-6.2 6.2 6.2" />
    </>
  ),
  stop: <rect x="7" y="7" width="10" height="10" rx="1.5" />,
  /** Los de la caja de escribir: llenos, para que se lean de un vistazo. */
  stopFull: <rect className="fill" x="6" y="6" width="12" height="12" rx="3" />,
  playFull: <path className="fill" d="M8 6.3v11.4c0 1 1.1 1.6 1.9 1l8.3-5.7a1.2 1.2 0 0 0 0-2L9.9 5.3C9.1 4.7 8 5.3 8 6.3z" />,
  mic: (
    <>
      <rect className="tint" x="8.75" y="3" width="6.5" height="11.5" rx="3.25" />
      <path d="M5.25 11.5a6.75 6.75 0 0 0 13.5 0" />
      <path d="M12 18.25V21" />
    </>
  ),
  /** Cuánto piensa el modelo: un medidor. */
  gauge: (
    <>
      <path d="M5.6 18a8.5 8.5 0 1 1 12.8 0" />
      <path d="m12 13 3.6-4.2" />
      <path d="M12 13h.01" strokeWidth="2.8" />
    </>
  ),
  folderOpen: (
    <>
      <path d="M4 18V7.5h6l2 2h7v2.5" />
      <path d="M4 18l2.6-6.5H21L18.4 18z" />
    </>
  ),
  folderPlus: (
    <>
      <path d="M4 7.5V18h16V9.5h-8l-2-2z" />
      <path d="M12 11.5v4.5M9.75 13.75h4.5" />
    </>
  ),
  drive: (
    <>
      <rect x="3.5" y="13" width="17" height="6" rx="1.5" />
      <path d="M5.5 13 8 6h8l2.5 7" />
      <path d="M16.5 16h.5" />
    </>
  ),
  branch: (
    <>
      <circle cx="6.5" cy="6" r="2.2" />
      <circle cx="6.5" cy="18" r="2.2" />
      <circle cx="17.5" cy="7" r="2.2" />
      <path d="M6.5 8.2v7.6" />
      <path d="M17.5 9.2c0 4.3-5.5 3.6-10 6.8" />
    </>
  ),
  chevr: <path d="m10 7 5 5-5 5" />,
  pulse: <path d="M3 12h4l2.5-6.5 4.5 13 2.5-6.5H21" />,
  chevl: <path d="m14 7-5 5 5 5" />,
  /** Pasar a la noche. */
  moon: <path d="M19.5 14.2A8 8 0 1 1 9.8 4.5a6.4 6.4 0 0 0 9.7 9.7z" />,
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" />
    </>
  ),
  // Equipo: modelos en este equipo y en la nube.
  chip: (
    <>
      <rect x="6.5" y="6.5" width="11" height="11" rx="2" />
      <path d="M9.5 3.5v3M14.5 3.5v3M9.5 17.5v3M14.5 17.5v3M3.5 9.5h3M3.5 14.5h3M17.5 9.5h3M17.5 14.5h3" />
    </>
  ),
  cloud: <path d="M7.5 18.5h10a3.5 3.5 0 0 0 .4-7A5.5 5.5 0 0 0 7.3 10a4.3 4.3 0 0 0 .2 8.5z" />,
  // La conversación (F5.3): pasos del trabajo y bloques.
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5.5" />
      <path d="M12 7.6v.4" />
    </>
  ),
  term: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <path d="m7.5 10 2.5 2-2.5 2" />
      <path d="M12.5 14.5h4" />
    </>
  ),
  test: (
    <>
      <path d="M9.5 4h5" />
      <path d="M10.5 4v5.2L5.8 17.3A1.8 1.8 0 0 0 7.4 20h9.2a1.8 1.8 0 0 0 1.6-2.7L13.5 9.2V4" />
      <path d="M7.8 14.5h8.4" />
    </>
  ),
  doc: (
    <>
      <path d="M7 3.5h7l4 4v13H7z" />
      <path d="M14 3.5v4h4" />
      <path d="M9.5 12.5h5M9.5 16h5" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.5-4.5" />
    </>
  ),
  web: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.4 2.4 3.5 5.2 3.5 8.5s-1.1 6.1-3.5 8.5c-2.4-2.4-3.5-5.2-3.5-8.5s1.1-6.1 3.5-8.5" />
    </>
  ),
  edit: (
    <>
      <path d="M4.5 19.5h4l10-10a2.1 2.1 0 0 0-4-4l-10 10z" />
      <path d="m13.5 6.5 4 4" />
    </>
  ),
  filePlus: (
    <>
      <path d="M7 3.5h7l4 4v13H7z" />
      <path d="M14 3.5v4h4" />
      <path d="M12.5 11v6M9.5 14h6" />
    </>
  ),
  think: (
    <>
      <path d="M5 6.5h14v9H10l-4 3.5v-3.5H5z" />
      <path d="M9 11h.01M12 11h.01M15 11h.01" />
    </>
  ),
  agent: (
    <>
      <circle cx="9" cy="9" r="3" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11 0" />
      <circle cx="17" cy="8.5" r="2.4" />
      <path d="M15.6 13.6A4.6 4.6 0 0 1 20.5 18" />
    </>
  ),
  code: (
    <>
      <path d="m8.5 8-4 4 4 4" />
      <path d="m15.5 8 4 4-4 4" />
      <path d="m13.5 6-3 12" />
    </>
  ),
  mem: <path d="M7 4h10v16l-5-3.5L7 20z" />,
  desk: (
    <>
      <rect x="3.5" y="5" width="17" height="11" rx="2" />
      <path d="M9 20h6M12 16v4" />
    </>
  ),
  lock: (
    <>
      <rect x="5.5" y="10.5" width="13" height="9.5" rx="2" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </>
  ),
  /** Permisos estrictos (lo que no está permitido, no pasa). */
  shield: (
    <>
      <path d="M12 3.5 19 6v6c0 4.2-2.9 7.3-7 8.5-4.1-1.2-7-4.3-7-8.5V6z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  ask: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.8 9.6a2.3 2.3 0 1 1 3.4 2c-.8.4-1.2 1-1.2 1.9" />
      <path d="M12 16.6v.4" />
    </>
  ),
  list: (
    <>
      <path d="M10 7h9.5M10 12h9.5M10 17h9.5" />
      <path d="M4.5 7h2.5M4.5 12h2.5M4.5 17h2.5" />
    </>
  ),
  table: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2" />
      <path d="M3.5 10h17M10 10v9" />
    </>
  ),
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
      <path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5" />
    </>
  ),
  dots: <path d="M6 12h.01M12 12h.01M18 12h.01" strokeWidth="2.6" />,
  data: <path d="M5.5 19V10M10.5 19V5.5M15.5 19v-7M20 19v-4" />,
  flag: (
    <>
      <path d="M5.5 20.5V4.5" />
      <path d="M5.5 5h11l-2 3.5 2 3.5h-11" />
    </>
  ),
  arrowDown: (
    <>
      <path d="M12 5v14" />
      <path d="m6 13 6 6 6-6" />
    </>
  ),
  /* Vista previa (docs/UX-VISTA-PREVIA.md) */
  preview: (
    <>
      <path d="M3 12s3.5-6 9-6 9 6 9 6-3.5 6-9 6-9-6-9-6z" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  browser: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <path d="M3.5 9h17" />
    </>
  ),
  fit: <path d="M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4" />,
  phone: (
    <>
      <rect x="7.5" y="3.5" width="9" height="17" rx="2" />
      <path d="M11 17.5h2" />
    </>
  ),
  tablet: (
    <>
      <rect x="5" y="3.5" width="14" height="17" rx="2" />
      <path d="M11 17.5h2" />
    </>
  ),
  monitor: (
    <>
      <rect x="3.5" y="5" width="17" height="11" rx="2" />
      <path d="M9 20h6M12 16v4" />
    </>
  ),
  ctx: <path d="M5 6.5h14M5 12h14M5 17.5h9" />,
  /** Memoria › Mapa: notas unidas. */
  graph: (
    <>
      <circle cx="6" cy="7" r="2.2" />
      <circle cx="18" cy="7.5" r="2.2" />
      <circle cx="12" cy="17.5" r="2.2" />
      <path d="M8.2 7.1h7.6M7.1 9 10.9 15.5M16.9 9.5 13.1 15.6" />
    </>
  ),
  tag: (
    <>
      <path d="M4.5 12.3V5h7.3l7.7 7.7-7.3 7.3z" />
      <circle cx="8.5" cy="8.8" r="1.2" />
    </>
  ),
  pin: (
    <>
      <path d="M9 4.5h6l-1 5 3 3H7l3-3z" />
      <path d="M12 12.5v7" />
    </>
  ),
  trash: <path d="M5 7h14M10 7V5h4v2M7 7l1 12.5h8L17 7" />,
  /** Traer (importar): entra a la bandeja. */
  download: (
    <>
      <path d="M12 4.5v10M7.5 10.5 12 15l4.5-4.5" />
      <path d="M5 16v3.5h14V16" />
    </>
  ),
  /** Llevar (exportar): sale de la bandeja. */
  upload: (
    <>
      <path d="M12 15V5M7.5 9.5 12 5l4.5 4.5" />
      <path d="M5 16v3.5h14V16" />
    </>
  ),
  merge: <path d="M7 4.5v5.5l5 4 5-4V4.5M12 14v5.5" />,
  retry: (
    <>
      <path d="M19 12a7 7 0 1 1-2.1-5" />
      <path d="M17.5 3.5V7H14" />
    </>
  ),
  undo: (
    <>
      <path d="M9 7 5 11l4 4" />
      <path d="M5 11h9a5 5 0 0 1 0 10h-2" />
    </>
  ),
  /** Adjuntar (clip). */
  clip: <path d="m20 11.3-7.9 7.9a5 5 0 0 1-7.1-7.1l8.2-8.2a3.35 3.35 0 0 1 4.75 4.75l-8.2 8.2a1.7 1.7 0 0 1-2.4-2.4l7.5-7.5" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof PATHS;

/** `small` = 14 px (dentro de botones y etiquetas); `drawn` = se dibuja al aparecer (resultados). */
export function Icon({ name, small, drawn, className }: { name: IconName; small?: boolean; drawn?: boolean; className?: string }) {
  const cls = ["ic", small && "s", drawn && "oc", className].filter(Boolean).join(" ");
  return (
    <svg className={cls} viewBox="0 0 24 24" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

/** Ícono de las asas de los paneles de orilla: el panel sombreado y una flecha hacia donde se iría. */
export function EdgeIcon({ side }: { side: "l" | "r" }) {
  return side === "l" ? (
    <svg className="ic edge-ic" viewBox="0 0 24 24" aria-hidden="true">
      <path className="col" d="M6 4.5h3.5v15H6A2.5 2.5 0 0 1 3.5 17V7A2.5 2.5 0 0 1 6 4.5z" />
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M9.5 4.5v15" />
      <path className="chev" d="m16 9.5-2.5 2.5 2.5 2.5" />
    </svg>
  ) : (
    <svg className="ic edge-ic" viewBox="0 0 24 24" aria-hidden="true">
      <path className="col" d="M14.5 4.5H18A2.5 2.5 0 0 1 20.5 7v10a2.5 2.5 0 0 1-2.5 2.5h-3.5z" />
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M14.5 4.5v15" />
      <path className="chev" d="m8 9.5 2.5 2.5L8 14.5" />
    </svg>
  );
}
