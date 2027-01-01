/**
 * Llevar y traer skills (docs/UX-SKILLS.md §6). Llevar: los de un proyecto o los generales, en un archivo, después de
 * enseñar qué se queda fuera y qué conviene revisar. Traer: entran como borradores a «Por revisar», donde los traigas.
 */
import { useEffect, useRef, useState } from "react";
import { toastError } from "../components/ui";
import { navigate } from "../nav";
import { Button, IconButton, notify } from "../ui";
import { usePanel } from "../ui/focus";
import { Icon } from "../ui/icons";
import { memoryReveal } from "../work/memory";
import { skillsExport, skillsImport, type PackResult } from "../work/skills";

const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}`);

/** `project`: su id; sin él, los que valen para todo. */
export function TakeSkills({ title, project, onClose }: { title: string; project?: string; onClose: () => void }) {
  const [check, setCheck] = useState<PackResult | null>(null);
  const [saved, setSaved] = useState<PackResult | null>(null);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  usePanel(box, onClose);
  useEffect(() => {
    skillsExport(title, project, true).then(setCheck, (e) => {
      toastError(e);
      onClose();
    });
    // Solo al abrir: cada vez que se abre se revisa de nuevo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = async () => {
    setBusy(true);
    try {
      setSaved(await skillsExport(title, project));
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  const n = check?.names.length ?? 0;
  return (
    <div className="sk-carry" ref={box} tabIndex={-1} role="region" aria-label={`Llevar los skills: ${title}`}>
      <div className="sk-carry-head">
        <p>{!check ? "Revisando qué llevan…" : n ? `${n === 1 ? "Va un skill" : `Van ${n} skills`} en un archivo. Las rutas de tu usuario se cambian por ~.` : "Ninguno se puede llevar."}</p>
        <IconButton icon="x" label="Cerrar" onClick={onClose} />
      </div>
      {check?.skipped.map((s) => (
        <p key={s.name} className="sk-stale">
          <Icon name="lock" small /> Se queda fuera {s.name}: {s.why}.
        </p>
      ))}
      {check?.review.map((r) => (
        <p key={r.name} className="sk-stale">
          <Icon name="alert" small /> {r.name} lleva {list(r.has)}: revísalo antes de compartirlo.
        </p>
      ))}
      <div className="sk-carry-foot">
        {saved ? (
          <>
            <p className="sk-hint">Guardado en Descargas: {saved.filename}</p>
            <Button size="sm" icon="folder" onClick={() => void memoryReveal(saved.path).catch(toastError)}>
              Mostrar
            </Button>
          </>
        ) : (
          <Button size="sm" variant="primary" icon="upload" sending={busy} disabled={!n} onClick={() => void save()}>
            Guardar en Descargas
          </Button>
        )}
      </div>
    </div>
  );
}

/** Elegir un archivo y mandar sus skills a «Por revisar». */
export function BringSkills({ project, onDone }: { project?: string; onDone: () => Promise<void> }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const read = async (f: File) => {
    setBusy(true);
    try {
      const r = await skillsImport(await f.text(), project);
      await onDone();
      const left = r.left.length ? ` No entró ${list(r.left.map((x) => `${x.name} (${x.why})`))}.` : "";
      if (r.added.length) {
        notify(`${r.added.length === 1 ? "Un skill" : `${r.added.length} skills`} de «${r.title}» por revisar.${left}`);
        if (!project) navigate({ kind: "skills", tab: "review" });
      } else notify(left ? left.trim() : `Ya tenías todo lo de «${r.title}»`);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void read(f);
        }}
      />
      <Button size="sm" variant="ghost" icon="download" sending={busy} title={project ? "Trae un archivo de skills para este proyecto" : "Trae un archivo de skills que valgan para todo"} onClick={() => input.current?.click()}>
        Traer
      </Button>
    </>
  );
}
