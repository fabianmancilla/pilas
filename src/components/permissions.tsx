/** El selector de permisos: en la conversación y en las cajas donde empieza una (por eso va aparte del chat). */
import { Select, Tag } from "../ui";
import type { PermissionsSnapshot } from "../pi/store";

export type PermMode = "seguro" | "estricto" | "auto" | "mirar";

export const PERM_HELP = {
  seguro: "Pregunta solo lo riesgoso: borrar en masa, git push/destructivo, instalar, secretos, escribir fuera del proyecto, herramientas externas (escritorio).",
  estricto: "Pregunta toda escritura, comando y herramienta externa.",
  auto: "No pregunta nada (como Pi sin Pilas).",
  mirar: "Solo mira: lee, busca y corre comandos que no cambian nada; todo lo demás pregunta (las rutinas sin supervisión lo niegan y lo dejan pendiente).",
} as const;

/** Modo de permisos de la tarea abierta (o de la tarea nueva) y el candado del modelo local. */
export function PermissionsControl({
  mode,
  perm,
  disabled,
  onChange,
  onForget,
}: {
  mode: PermMode;
  perm: PermissionsSnapshot | null;
  disabled: boolean;
  onChange: (m: PermMode) => void;
  /** Olvidar lo que permitiste «en esta conversación». */
  onForget?: () => void;
}) {
  const allows = onForget ? (perm?.allows ?? []) : [];
  return (
    <>
      <Select<PermMode | "olvidar">
        variant="quiet"
        align="start"
        className="perm-mode"
        ariaLabel="Permisos"
        value={mode}
        disabled={disabled}
        title={`Permisos · ${PERM_HELP[mode]}${perm?.codex ? `\n${perm.codex}` : ""}${perm?.allows.length ? `\nPermitido en esta sesión: ${perm.allows.join(", ")}` : ""}`}
        onChange={(v) => (v === "olvidar" ? onForget?.() : onChange(v))}
        options={[
          { value: "seguro", label: "seguro", icon: "lock" },
          { value: "estricto", label: "estricto", icon: "shield" },
          { value: "auto", label: "auto", icon: "agent" },
          { value: "mirar", label: "solo mirar", icon: "eye" },
          ...(allows.length ? [{ value: "olvidar" as const, label: "Olvidar", hint: allows.join(", "), group: "Ya permitido en esta conversación" }] : []),
        ]}
      />
      {perm?.codex && (
        <Tag title={perm.codex}>sandbox de Codex</Tag>
      )}
      {perm?.local.model && (
        <Tag icon="chip" title="Modelo local en uso. Pilas permite uno a la vez para no saturar la memoria.">
          {perm.local.model.split("/").slice(1).join("/")}
          {perm.local.waiting > 0 && ` · ${perm.local.waiting} en espera`}
        </Tag>
      )}
    </>
  );
}
