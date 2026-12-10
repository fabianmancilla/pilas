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
  chev: <path d="m7 10 5 5 5-5" />,
  x: <path d="m7 7 10 10M17 7 7 17" />,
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
  send: (
    <>
      <path d="M5 12h12" />
      <path d="m12 6 6 6-6 6" />
    </>
  ),
  stop: <rect x="7" y="7" width="10" height="10" rx="1.5" />,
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
