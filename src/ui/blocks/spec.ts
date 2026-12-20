// El catálogo de bloques vive en el motor (`engine/lib/blocks-spec.ts`): Pi lo carga al arrancar y, en la Pilas
// instalada, el motor va dentro del instalador sin el resto del repo. La ventana lo importa desde aquí
// (`ui/blocks/spec`); con extensión `.ts`, que es como lo cargan Node y Pi.
export * from "../../../engine/lib/blocks-spec.ts";
