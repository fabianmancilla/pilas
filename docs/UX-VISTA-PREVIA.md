# Vista previa (panel de creaciones / «artifacts»)

Propuesta del 11 dic. Estado: **fase 1 hecha (11 dic)**; **fases 2–4 hechas (21 dic, §13)**; maqueta aprobada `pilas-diseno/Vista previa v1.html`. Decisiones de §9 tomadas como se recomendaron. Pedido: «necesitamos un panel de artifacts en el sistema…
para poder previsualizar creaciones en tiempo real».

## 1. En una línea

Lo que el modelo crea (una página, un SVG, un documento, una imagen, una app que corre en `localhost`)
se ve **funcionando** en un panel junto a la conversación, **mientras lo escribe**, y cada cambio
posterior se refleja ahí mismo, con sus versiones.

## 2. Cómo lo resuelven otros (dic 2026)

| Herramienta | Dónde vive | Qué hace bien | Qué no nos sirve |
|---|---|---|---|
| Claude (artifacts) | Ventana al lado del chat; biblioteca aparte | Vista ↔ Código, se actualiza en su lugar, historial de versiones, «Edit with Claude» sobre lo marcado | El artifact vive en el mensaje, no en tus archivos |
| ChatGPT Canvas | Pantalla dividida chat / editor | Renderiza HTML y React; editas y pides cambios en el mismo lienzo | Igual: el contenido no es un archivo de tu proyecto |
| v0 / Bolt / Lovable | Panel de vista previa con su servidor | Tamaños de dispositivo, app de varios archivos, errores de consola al modelo | Atado a su nube y su stack |
| Panel de vista previa de Hermes | Panel al lado del chat, con pestañas | Abre archivos locales y URLs `localhost`, se recarga | Lo abre el agente a mano; sin versiones ni avance en vivo |

Fuentes: Claude Help Center «What are artifacts and how do I use them?» y guía 2026 de ai-toolbox;
OpenAI «Prototyping with canvas in ChatGPT»; issues de Tauri sobre vistas previas en iframe (#12767,
solomd #859, shifu #240: protocolo propio + `sandbox` sin `allow-same-origin`).

**Lo que nos distingue:** en Pilas lo creado **ya es un archivo en la carpeta del proyecto** y cada
cambio queda en el diario (`changes.rs`, con el contenido de antes y después). La vista previa no
inventa otro almacén: muestra esos archivos, y las versiones salen del diario sin costo.

## 3. Conceptos

- **Creación**: un archivo que se puede ver (`.html`, `.svg`, `.md`, imágenes; después `.pdf`, video)
  que la tarea escribió o cambió, o una dirección `http://localhost:…` que un comando de la tarea
  anunció. Pilas las detecta solo, por las herramientas (`write`/`edit`) y la salida de los comandos:
  **0 tokens**, el modelo no tiene que hacer nada distinto.
- **Versión**: cada cambio del diario a esa creación (v1 = cuando se escribió, v2… = cada `edit`).
- **En vivo**: mientras el modelo escribe el archivo (`toolcall_delta`, §14 de UX-CONVERSACION), el
  panel pinta lo que va llegando, cada ~400 ms.

| Estado | Quién lo cambia | Se ve como |
|---|---|---|
| Escribiéndose | el modelo | punto que late + «Escribiendo… 212 líneas»; la página se arma sola |
| Lista | Pilas, al terminar la herramienta | la página del disco; «v3 · 13:01» |
| Cambió por fuera | Pilas (vigila el archivo) | se recarga sola conservando el desplazamiento |
| Con errores | la página (su consola) | «2 errores en la consola · Pedir que lo arregle» |
| Ya no existe | el disco | «Se borró o se movió»; quedan sus versiones |

## 4. Dónde vive: cuatro modelos comparados

| Trabajo del usuario | A · Panel a la derecha | B · Pestaña de la tarea | C · Ventana aparte | D · Solo en la conversación |
|---|---|---|---|---|
| Verla armarse mientras conversas | ✅ lado a lado | ❌ o una o la otra | ✅ con dos monitores | ⚠️ chica |
| Revisar a fondo / interactuar | ✅ ancho ajustable | ✅ pantalla completa | ✅ | ❌ |
| Saber que hay algo que ver | ⚠️ si está cerrado | ❌ | ❌ | ✅ |
| Volver a una creación de antes | ✅ selector | ✅ | ⚠️ | ⚠️ buscando |
| Coherencia con Pilas hoy | ✅ es la orilla de «Contexto» | ⚠️ ya hay Conversación · Resultados | nueva | ✅ como la tarjeta de cambios |

**Recomendación: A + D, con C como opción.** En la conversación, la tarjeta del archivo lleva una
miniatura en vivo y «Abrir en la vista previa» (D, para saber que existe). El panel vive en la orilla
derecha (A), donde hoy está «Contexto». Mientras está abierto, Contexto queda como pestaña en esa
orilla. El ancho se ajusta arrastrando el borde y se recuerda; la conversación se angosta sola,
porque desde la v3 se mide contra su área. «Ventana aparte» (C) despega el panel a otra ventana para
un segundo monitor.

## 5. Pantalla

```
┌──────────────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ Pilas                                   Tarea: Candidatos a patente                                   Contexto > │
├──────────────┬──────────────────────────────────────────────┬────────────────────────────────────────────────────┤
│ Menu (riel)  │ CONVERSACION (se angosta sola)               │ VISTA PREVIA                    [x]                │
│              │                                              │ informe.html v   Vista | Codigo                    │
│ Inicio       │ 12:54  Genero el HTML visual:                │ Ajustar Tel Tab Esc   v3 de 5 < >                  │
│ General      │                                              │                                                    │
│ Proyectos    │ 12:57  Escribe docs/informe.html             │ +------------------------------------------+       │
│   tablero    │        [miniatura en vivo]                   │ |                                          |       │
│   Pilas      │        Abrir en la vista previa              │ |   (la pagina, corriendo de verdad)       |       │
│              │                                              │ |                                          |       │
│              │        > 3 pasos  Corrio 2 comandos          │ +------------------------------------------+       │
│              │                                              │ Escribiendo... 212 lineas                          │
│              │ 13:01  Los flujos ya parten limpios          │ 2 errores en la consola  Pedir arreglo             │
│              │                                              │ Abrir en el navegador   Ventana aparte             │
│              │ [Trabajando - Escribiendo un archivo]        │                                                    │
│              │ [ Algo que cambiar?          ]               │                                                    │
├──────────────┴──────────────────────────────────────────────┴────────────────────────────────────────────────────┤
│                                                                                  arrastra el borde para el ancho │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

Partes del panel:
1. **Encabezado**: selector de creaciones de la tarea (punto que late en la que se escribe ahora),
   **Vista | Código**, cerrar (×, Esc).
2. **Barra**: ancho del lienzo (Ajustar · Teléfono 390 · Tableta 820 · Escritorio 1280) y versiones
   («v3 de 5 · ‹ ›», con «Comparar con la anterior» en la fase 2).
3. **Lienzo**: la página corriendo de verdad (iframe aislado, §7); en Código, el texto con números de
   línea y, si cambió, las líneas nuevas marcadas.
4. **Pie**: qué pasa («Escribiendo… 212 líneas», «v3 · 13:01»), errores de su consola con
   **«Pedir que lo arregle»** (manda el error como tu siguiente mensaje), «Abrir en el navegador»,
   «Ventana aparte».

## 6. Flujos

| Flujo | Pasos | Cómo |
|---|---|---|
| Ver una página mientras se crea | 0 | La primera creación de la tarea abre el panel sola; se arma mientras llega |
| Abrir una creación de antes | 1–2 | Selector del panel, o «Abrir en la vista previa» en su tarjeta |
| Volver a una versión | 1 | «‹» en la barra (solo mirar; «Restaurar esta» usa Deshacer de Resultados) |
| Arreglar un error de la página | 1 | «Pedir que lo arregle» |
| Verla en otro monitor | 1 | «Ventana aparte» |
| Ver la app de un servidor (`npm run dev`) | 1 | Aparece como creación «localhost:5173» en el selector (fase 3) |

## 7. Arquitectura (honesta)

- **Servir los archivos**: un protocolo propio de Rust (`pilas-vista://<tarea>/<ruta>`) que solo
  entrega archivos dentro de la carpeta del proyecto de esa tarea (rutas normalizadas; nada de `..`
  ni junctions hacia fuera). Así funcionan las rutas relativas (CSS, imágenes, otros `.js`).
- **Aislamiento**: `<iframe sandbox="allow-scripts allow-forms allow-modals">` **sin**
  `allow-same-origin`: la página corre, pero no ve a Pilas, no llega a sus comandos (IPC) ni a sus
  datos. Lo que pidió atención en los issues de otros proyectos (`allow-same-origin` + scope abierto)
  se evita de origen.
- **En vivo**: `store.ts` ya tiene el texto a medias (`draft`); el panel lo pinta cada ~400 ms. Al terminar
  la herramienta, cambia a la URL del archivo. (Era `srcdoc` + `<base>`; desde §15 va por el protocolo.)
- **Recarga y versiones**: el diario de cambios ya guarda antes/después (`changes`); un comando nuevo
  devuelve las versiones de un archivo. Para cambios hechos por fuera, revisar la fecha del archivo
  mientras el panel lo muestra (cada ~1 s, sin dependencias nuevas; `notify` no está en el árbol y
  sería una descarga a revisar).
- **Errores de consola**: un script pequeño inyectado en la respuesta del protocolo manda
  `window.onerror` y `console.error` al panel por `postMessage` (sin dar acceso a Pilas).
- **Tokens del modelo**: 0. Nada nuevo en su prompt.
- **localhost** (fase 3): el iframe apunta a la URL; el servidor lo arranca el modelo con su comando.
  Para que no muera al terminar el comando hace falta un «proceso de fondo de la tarea» atado a Pilas
  (Job Object), con su propio renglón en Contexto. Es la parte más grande; va al final.

## 8. Fases (cada una sirve sola)

| Fase | Qué verías | Cómo |
|---|---|---|
| 1 | Panel a la derecha con HTML, SVG, Markdown e imágenes de la tarea; se arma en vivo; Vista/Código; anchos; errores de consola y «Pedir que lo arregle»; miniatura en la tarjeta del archivo | protocolo + iframe aislado + `draft` del store |
| 2 ✅ | Versiones (‹ ›, comparar con la anterior), «Ventana aparte», recarga con cambios hechos por fuera | diario de cambios + ventana Tauri + fecha del archivo |
| 3 ✅ | Apps con servidor (`localhost`) y PDF/video | la dirección que aparece en la conversación + prueba del puerto |
| 4 ✅ | «Señalar» en la vista: haces clic en un elemento y escribes qué cambiar; va en tu mensaje con su selector | script de selección en el iframe |

Nada se descarga ni se instala en ninguna fase.

## 9. Decisiones abiertas

1. **¿Se abre sola?** Recomendación: sí, la primera vez que la tarea crea algo que se puede ver;
   después solo late el punto y la miniatura. Cambia: §6, el panel y la tarjeta del archivo.
2. **¿Las páginas pueden usar internet** (Tailwind por CDN, fuentes)? Recomendación: sí, porque el
   iframe no puede tocar Pilas ni tus archivos fuera del proyecto, con un interruptor «Sin internet»
   por si quieres probarla sin conexión. Cambia: §7.
3. **Contexto y vista previa a la vez.** Recomendación: no; la vista previa ocupa la orilla y
   Contexto queda como pestaña, porque los dos a la vez dejan la conversación en ~500 px a 1366.
   Cambia: §4 y §5.

## 10. Fase 1: cómo quedó (11 dic)

- **Rust** `preview.rs`: protocolo `pilas-vista` (en WebView2 se pide como `http://pilas-vista.localhost/<ejecución>/<ruta>`; en WKWebView, Mac, como `pilas-vista://localhost/<ejecución>/<ruta>`: `creations.ts › vistaOrigin`).
  Solo entrega archivos dentro de `runs.cwd` (rutas resueltas con `canonicalize`; `..`, absolutas y `:` se rechazan; probado
  con `%2e%2e`, `C:/Windows/win.ini` y otra ejecución: 400/404). A las páginas HTML les antepone el espía de errores
  (`window.onerror`, `unhandledrejection`, `console.error` → `postMessage`); con `?raw=1` entrega el texto tal cual (pestaña
  Código). `Cache-Control: no-store` y `Access-Control-Allow-Origin: *` (la ventana lee el texto con `fetch`). Comando
  `preview_open` (abrir con el programa de Windows).
- **Creaciones** `src/ui/work/creations.ts`: de los `write`/`edit` de la ejecución que se ve, una por archivo, la más reciente
  primero; `.html .htm .svg .png .jpg .jpeg .gif .webp .md`. Si el modelo manda el contenido antes que la ruta (Inkling y también
  glm-5-turbo, medido), se reconoce por cómo empieza (`<!DOCTYPE html`, `<html`, `<svg`) y se ve como «archivo nuevo».
- **Panel** `src/views/Preview.tsx` + `Preview.css`; pestañas `TaskSide.tsx` en la orilla derecha (App.tsx deja `#ctx-slot`
  como `.side-slot`). La orilla se ensancha con `panels.nowW` → `--now-w` en `.app` (automático 42 % de lo que queda junto al menú,
  400–760 px; arrastrar el borde lo cambia y se recuerda en `pilas.vista.ancho`; doble clic: automático).
  Iframe `sandbox="allow-scripts allow-forms allow-modals"` (sin `allow-same-origin` ni `allow-popups`). En vivo: a lo
  más cada 400 ms (§15). Errores: cuenta los del iframe que se ve (`e.source`), ignora los de la página a
  medias y los repetidos; «Pedir que lo arregle» deja el texto en tu caja de mensaje.
- **Se abre sola** la primera vez que una tarea crea algo que se puede ver mientras la miras (`pilas.vista.abierta.<tarea>`);
  lo nuevo que se escribe se sigue solo. Las tareas viejas abren en Contexto, con la pestaña disponible.
- **Conversación**: la tarjeta de un archivo que se puede ver dice «Abrir en la vista previa»; las páginas y SVG escritos con
  `write` llevan miniatura (iframe `sandbox=""`, sin scripts).
- Pruebas: `cargo test --lib preview::` (rutas, límites, espía) y `node scripts/ui/conversacion-test.ts` (creaciones, rutas,
  archivo sin ruta). En vivo con glm-5-turbo en la copia de prueba: se abrió sola, la página se armó mientras se escribía,
  el error de una función inexistente llegó al pie y «Pedir que lo arregle» llenó la caja.

### Markdown en la vista previa (12 dic)

- Los `.md` se ven con el mismo `Markdown` de la conversación. Con `base` (la carpeta del archivo en `pilas-vista`), sus
  imágenes se muestran y las relativas (`![](img/logo.svg)`) se resuelven contra esa carpeta; en la conversación las imágenes
  siguen siendo enlace (no se cargan solas).
- Diagramas ` ```mermaid ` dibujados (`components/Mermaid.tsx`), también en las respuestas de la conversación. La librería
  (mermaid 12.4.1, ~166 KB gzip) se carga solo con el primer diagrama; `securityLevel: "strict"`. Se encogen hasta 3/4 de su
  tamaño y, si no caben, se desplazan de lado dentro de su recuadro (antes un flujo horizontal quedaba con letra de 6 px). Un
  diagrama a medias o con errores muestra su código y una línea con el error.
- Límite que queda: mientras se escribe, un `.md` aparece cuando llega su nombre (GLM e Inkling lo mandan al final).
- Probado en vivo con glm-5-turbo: `guia.md` con logo relativo (cargó, 240 px), tabla y flujo de 4 pasos.

## 11. Archivos de Office (12 dic)

- PowerPoint, Excel y Word no salen de `write`/`edit` sino de los helpers del skill `office`, que imprimen
  `"output": "<ruta>"`; `creations.ts › officeOutputs` los reconoce en la salida de `bash` cuando el comando
  usa `run.mjs` (kind `office`).
- El panel pide `preview_office` (preview.rs): el Office instalado exporta un PDF y `pypdfium2` lo vuelve
  PNG por página (`run.mjs office_render`, el mismo lanzador del modelo). Caché por archivo + fecha +
  tamaño en `<datos>/vista/<ejecución>/<huella>/` (7 días), una conversión a la vez, proceso atado al Job
  de Pilas; se sirven por `pilas-vista` bajo `__office/<huella>/page-N.png`.
- Se ven como hojas apiladas con su número; la barra dice «Presentación · 5 diapositivas» y el botón abre
  el archivo en PowerPoint/Excel/Word. Excel se exporta horizontal y a lo ancho de una página (solo para
  verla; el libro se abre de solo lectura).
- Medido: primera vez ~5–8 s (abrir Office), después 1 s (caché).
- **macOS sin Office (15 dic).** Si falta la app que abre el archivo (se mira `/Applications` y
  `~/Applications`, como `office_mac.py`; ni se lanza Office) o Office falla (permiso de Automatización,
  error, tiempo), lo dibuja Quick Look (`/usr/bin/qlmanage`, viene con el sistema, no es AppleScript):
  `qlmanage -p -o` deja `<nombre>.qlpreview/Preview.html` con **todo** el documento (páginas de Word,
  hojas de Excel con pestañas, diapositivas) en formato simplificado; se guarda en la misma caché como
  `__office/<huella>/ql/` y el panel lo muestra en un iframe con el aviso «Vista simplificada de macOS…».
  Si no sale, `qlmanage -t` (solo la primera página, `page-1.png`). Si tampoco, el error de siempre.
  Máximo 30 s (la miniatura 10 s: cuando la vista falla, `-t` se queda colgado) y se mata al pasarse.
  - Quick Look no abre las presentaciones con notas del orador hechas con python-pptx (OfficeImport da -1;
    las del skill `office` las llevan): se reintenta con una copia sin `ppt/notesSlides/*` (`zip -d`).
  - La caché de Quick Look vale mientras falte la app (al instalarla se vuelve a intentar con Office), o
    10 min si fue Office el que falló. Windows no cambia: todo esto es `#[cfg(target_os = "macos")]`.

## 12. Visor: lo que la conversación entrega o menciona (14 dic)

El panel de vista previa también es el **visor** de los archivos que el agente entrega o menciona, aunque
estén fuera de la carpeta de la tarea (su convención es `~/Desktop/outputs/<proyecto>/`). Antes había que
pedirle que los abriera y se abrían por fuera.

- **En la conversación**: debajo de cada respuesta, una tarjeta por archivo que se puede ver (imagen con
  miniatura; página, Markdown, PDF y Office con su tipo y tamaño). Salen del texto (rutas absolutas de Mac
  y Windows, `~/…`, relativas a la carpeta, enlaces e imágenes de Markdown, código en línea; no de los
  bloques de código ni de las direcciones web) y de los comandos (`cp`, python, `say -o`…), aunque los
  pasos estén plegados. Las rutas en código en línea y los enlaces del texto también se abren de un clic.
  Los adjuntos tuyos que se pueden ver se abren igual. Extracción pura: `src/ui/work/mentions.ts`.
- **Un clic** abre el panel en ese archivo (se suma a las creaciones en el mismo menú). El panel solo se
  abre cuando lo pides; se cierra con ✕ o Esc. La apertura automática de la primera creación (§10) no cambió.
- En el panel: imágenes, SVG, HTML (aislado como siempre, sus CSS/JS/imágenes relativos desde SU carpeta),
  Markdown renderizado (sin HTML crudo), PDF con el visor del propio webview, y Office (§11). Botones
  «Abrir con la app del sistema» (en páginas: «Abrir en el navegador») y «Mostrar en Finder / en el Explorador».
- **Permiso de lectura** (`src-tauri/src/visor.rs`): la ventana pide `visor_file(ejecución, mención)` y
  Rust solo lo aprueba si la mención aparece, como ruta completa, en la sesión de ESA ejecución (tu texto
  con adjuntos, el texto del agente o los argumentos de sus herramientas; no la salida de los comandos ni el
  razonamiento), resuelta a ruta canónica (un enlace simbólico se juzga por su destino), existente, con
  extensión de la lista que se ve y de hasta 50 MB. Aprobado, queda un permiso en memoria
  `__ver/<id>/<nombre>` atado a esa ejecución; `pilas-vista` solo entrega por ahí ese archivo y, para
  páginas y Markdown, recursos de su carpeta (CSS, JS, imágenes, fuentes, hasta 25 MB; nunca de la raíz ni
  de toda tu carpeta personal). La página aislada (origen `null`) recibe CORS solo para CSS/JS/fuentes: no
  puede leer imágenes ni documentos con `fetch`. Todo con `nosniff`.

## 13. Fases 2–4 (21 dic)

Todo vive en el mismo visor (`components/Viewer.tsx` → `views/Preview.tsx`); nada nuevo bloquea la pantalla
y nada se descarga ni se instala.

**Versiones (fase 2).** Salen del diario de cambios que ya existía (`changes.rs`: cada `edit`/`write`
guarda el contenido de antes y de después, hasta 2 MB, 30 días). `preview_versions` arma la lista: el
archivo antes de la primera tarea (si existía), lo que dejó cada cambio y, si lo que hay en disco no es lo
último del diario, «cambió por fuera»; sin repetir seguidas, solo las que tienen copia, las últimas 30.
- En la barra: `‹ v3 de 5 ›` y **Comparar** (lado a lado con la anterior, cada lado con su rótulo
  «Antes · v2 · 15:20 · tarea» / «Ahora · v3 · …»; en Vista o en Código).
- Viendo una versión vieja, el pie lo dice en ámbar («Viendo v1 · 15:20 · …: no es lo que hay ahora») con
  **Ver la actual**. No hay «restaurar»: deshacer ya está en Resultados (por intento y por archivo).
- `pilas-vista` entrega una versión con `?ver=<hash>` **solo si ese hash está en el diario de ESE archivo**
  (antes o después de algún cambio): no sirve para leer copias de otros archivos. Las rutas relativas de una
  versión vieja (CSS, imágenes) se resuelven contra lo que hay ahora en la carpeta.

**Cambios hechos por fuera (fase 2).** Mientras el visor se ve, `preview_stat` mira cada 1.5 s la fecha y
el tamaño del archivo; si cambian (un comando, otro programa, tú), se vuelve a cargar y el pie dice
«Cambió por fuera · 15:26». El primer vistazo solo toma la referencia (abrirlo no lo recarga). Si el archivo
desaparece: «Ya no existe: se borró o se movió». Office se vuelve a dibujar igual.

**Ventana aparte (fase 2).** Un botón en la barra abre el archivo (o la app) en su propia ventana para otro
monitor o junto al editor, y cierra el visor. Una ventana por archivo (si ya está abierta, se trae al
frente). Es la misma interfaz montando solo `views/PreviewWindow.tsx` (`#vista?run=…&rel=…&kind=…&task=…`,
`main.tsx`: nada de la app corre ahí). Se recarga sola con los cambios, tiene versiones y Señalar, y lo que
pides desde ahí («Pedir que lo arregle», «Señalar») va a **tu mensaje en esa tarea** en la ventana principal
(`preview_to_main` → evento `vista-ask` → `work/vistaAsk.ts`), que se abre en esa tarea y pasa al frente.
Cerrarla la cierra de verdad: solo la ventana principal se oculta al cerrar (`lib.rs`). Permisos: la
capacidad `default` cubre `main` y `vista-*`.

**Apps en `localhost` (fase 3).** No hay procesos de fondo propios: el modelo levanta el servidor como
siempre y Pilas toma la dirección de lo que se dijo — la salida de un comando («Local: http://localhost:5173/»)
o el texto del agente. `127.0.0.1`, `0.0.0.0` y `[::1]` cuentan como `localhost`; una por puerto; no las de
API (`/api`, `/v1`, `/health`…) ni el origen de la propia ventana (en desarrollo Pilas corre en
`localhost:1420`). Aparece en el selector como «App · localhost:5173» (al final, después de los archivos).
- Se ve en un iframe con su propio origen (`allow-same-origin` para que sus llamadas a su servidor
  funcionen; no llega a Pilas porque es otro origen), con los mismos anchos (teléfono, tableta, escritorio),
  **Recargar**, abrir en el navegador y ventana aparte.
- `preview_probe` prueba el puerto cada 3 s (IPv4 e IPv6: Vite y Node recientes escuchan solo en `::1`).
  Si no responde, en lugar de la página de error del navegador: «localhost:8765 no responde. El servidor no
  está corriendo: se cerró o todavía está arrancando» con **Probar otra vez**.
- Sin espía de errores ni Señalar: es otro origen y no se le puede anteponer nada.

**Video (fase 3).** `.mp4` y `.webm` (lo que reproduce el webview) como creación, como mención en la
conversación (tarjeta «Video · 92 KB») y en el visor con los controles del reproductor. `pilas-vista`
entrega video y audio por partes (`Range` → 206 con `Content-Range`, trozos de hasta 8 MB, sin leer el
archivo entero), así que se puede adelantar; un video de fuera de la carpeta puede pesar hasta 4 GB (lo demás,
50 MB). PDF ya estaba (§12).

**Señalar (fase 4).** En una página (Vista, la versión que se ve, cuando terminó de escribirse), **Señalar**
pone la página en modo «elige algo»: el elemento bajo el ratón se marca y el clic no le llega a la página. Al
elegir, el pie muestra su selector (`header › button.boton-comprar`) y su texto, con un campo «Qué cambiar
aquí»; Enter (o «A mi mensaje») lo **suma** a lo que estés escribiendo:
«En sitio/index.html, `body > header > button.boton-comprar` («Agregar al carrito»): Que diga Comprar ahora».
No se manda solo: puedes señalar varias cosas («2 cosas van en tu mensaje · Señalar otra») y enviar al final.
Esc cancela. El script es parte del espía que ya se anteponía a cada página (`preview.rs › SPY`): solo
habla con `parent` por `postMessage`; el selector usa `#id` si hay, si no etiqueta + hasta dos clases +
`:nth-of-type`, hasta 5 niveles.

**Pruebas.** `cargo test --lib preview::` (trozos de video, versiones del diario, el espía trae Señalar),
`visor::` (video, tope por tipo), `node scripts/ui/conversacion-test.ts` (video, `?ver=`, apps en localhost)
y `scripts/ui/visor-test.ts` (menciones de video). En vivo en la copia de prueba con glm-5-turbo: una página
con tres versiones (v1 tenía «Comprar»; Comparar v2|v3 mostró el pie nuevo solo a la derecha), un cambio
hecho por fuera (se recargó sola, v4 de 4), Señalar con clics de verdad dentro del iframe (dos cosas a tu
mensaje), la ventana aparte (Señalar desde ahí llegó a la tarea en la ventana principal; WM_CLOSE la cerró de
verdad sin cerrar Pilas), un video de 6 s adelantado al segundo 4 y una app en `localhost:8765` (responde →
se ve; servidor apagado → «no responde»).

**Para probar en pantalla con CDP**: `cdp.mjs shot` con tamaño fuerza escala 1 y un iframe de otro origen se
sigue acomodando a la escala real (con 150 % la página se veía corrida a la derecha): para la vista previa,
`shot` sin tamaño. `click x y` da clics de verdad (también dentro del iframe) y `CDP_VENTANA='#vista?'`
apunta a una ventana aparte.

## 14. Al lado o en grande, y por proyecto (21 dic)

Entre §13 y esta sección la vista previa fue solo un modal: no dejaba conversar mientras la veías. Ahora una página o una app abre
**al lado** de la conversación y una imagen o un documento **en grande**; un botón pasa de uno a otro. El proyecto tiene su pestaña
**Artifacts**, que sale del diario de cambios: no incluye lo que dejó un comando (Office, imágenes generadas) ni lo que está fuera de
la carpeta de la tarea. Reglas en `docs/DESIGN.md` › El visor y Artifacts.

## 15. Un prototipo que se traba no congela Pilas (26 dic)

**Medido.** En macOS, un `while(true)` en una página de la vista previa, en el borrador en vivo o en una app de `localhost` detenía toda
la ventana: WKWebView corre todos los marcos en el mismo proceso. Las miniaturas de Artifacts también corren los prototipos, así que
bastaba abrir esa pestaña. En Chrome (lo que usa WebView2) no pasa: cada sitio ya tiene su proceso.

**Cómo quedó.** Cada marco (`src/components/SafeFrame.tsx`) corre en su propio proceso y Pilas le pregunta si contesta. A los 3 s sin
respuesta, un aviso encima del marco: «Este prototipo se trabó», con **Detener** y **Pedir que lo arregle**. Si vuelve a contestar, el
aviso se quita solo. Una miniatura trabada se quita sin preguntar y queda su ícono.

- **Un proceso por marco** (`platform/vista_macos.rs`). WebKit sabe hacerlo («site isolation») pero lo trae apagado, marcado inestable y
  sin API pública. Se enciende al crear la ventana, desde macOS 27; por eso `main` lleva `create: false` y la crea `lib.rs`. Si un macOS no
  lo tiene, todo queda como antes. `PILAS_VISTA_JUNTA=1` lo apaga, para comparar o si un macOS nuevo lo rompe.
- **Una dirección por marco**: `pilas-vista://<marco>.localhost/…` (Windows: `http://pilas-vista.<marco>.localhost/…`). El proceso va por
  sitio: con la misma dirección, el siguiente prototipo caería en el proceso trabado.
- **Primero una página vacía** en esa dirección (`__inicio`), para anotar su proceso; luego el prototipo. Trabado desde su primera línea,
  WebKit ya no contesta cuál es.
- **De uno en uno** (`frameWatch.ts › Turns`). Con un proceso por marco, los que piden archivos por `pilas-vista` a la vez se estorban:
  de cinco cargaban dos o tres. El que no termina cede el turno a los 2.5 s.
- **Al quitarlo se termina su proceso** (`preview_end`): WebKit lo deja al 100 % de CPU. Solo procesos web que Pilas anotó, con su hora de
  arranque, y nunca el de la ventana. Una app que se trabó al cargar no alcanzó a anotarse: se busca, entre los de esta Pilas, el
  desconocido que no suelta la CPU.
- **El latido no cuenta** con la ventana tapada o sin foco (el sistema pausa los marcos), si el reloj de la propia ventana se retrasó, ni
  durante un `alert`.
- **El borrador en vivo** va por el protocolo (`?borrador=<marco>`, en memoria): `srcdoc` siempre comparte el proceso de la ventana.
- **Los PDF en Mac** se entregan desde la ventana (`blob:`), donde su visor ya estaba probado.
- **Las apps de `localhost`** no llevan el espía: se le pregunta a WebKit cada 2 s. En Windows no hay a quién preguntarle: la ventana
  sigue viva, pero sin aviso.

**El ratón (28 dic).** El 28 de diciembre Pilas dejó de responder a todos los clics al quitar un artifact con el ratón encima. WebKit
entrega los eventos del ratón de uno en uno y espera la respuesta del marco que lo recibió; con un proceso por marco, si ese marco se quita
o se traba antes de contestar, la fila se detiene para **toda** la ventana (en el registro: `handleMouseEvent: skipped … possibly stuck?`).
Reproducido fuera de Pilas en macOS 27.2: ni quitar el marco ni terminar su proceso la destraban; solo volver a cargar la página.

- **Se despide antes de irse** (`SafeFrame.tsx › Frame`): al quitarlo deja de recibir el ratón y la página espera 40 ms (`GOODBYE`). Sin
  pausa se bloqueó 5 de 25 veces; con 15 y con 40 ms, 0 de 45. Un marco que tarda 60 ms por evento sí se escapa (7 de 18): lo cubre lo que sigue.
- **Si aun así se queda sin ratón, se rescata sola** (`work/rescue.ts`, `vista_macos.rs › mouse` y `rescue`): tras quitar un marco, y
  mientras uno está trabado, se le pregunta a WebKit si terminó con el ratón. Tres «no» seguidos y la ventana se vuelve a cargar donde
  estabas, con lo que escribías; el prototipo trabado aparece detenido. Los adjuntos sin mandar se pierden. Con un menú abierto no se decide nada.

**Costo**: unos 20–30 MB por marco mientras se ve; se liberan al salir. Pruebas: `node scripts/ui/vista-test.ts` y
`cargo test --lib -- vista preview`. **Sin probar a mano en Windows**: la forma de sus direcciones y el aviso se probaron en Chrome.
