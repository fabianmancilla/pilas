# Medir la ventana

Cuánto pesa, si se lee, si cabe, si el teclado hace lo que debe y qué brinca. Abre la interfaz de verdad con un Rust de mentiras y datos de ejemplo: no toca tus datos, no gasta modelos, no abre ventanas ni te quita el foco.

```sh
node bench/ui/medir.mjs todo                      # antes de subir un cambio de la ventana
node bench/ui/medir.mjs peso                      # una sola
node bench/ui/medir.mjs teclas --solo imagen      # solo los guiones que lo dicen en su nombre
node bench/ui/medir.mjs contraste --raiz ../otra  # otra copia: la carpeta que tiene `src/`
```

Sale con 1 si algo pasó de su límite (`limites.mjs`), con 2 si no midió nada, y deja el detalle en `bench/ui/.work/<medida>-<carpeta>.txt`, fuera de git: qué texto, qué pantalla, qué guion y qué esperaba.

| Medida | Qué mide | Dónde | Tarda |
|---|---|---|---|
| `peso` | JS y CSS que se piden al abrir (sumados, y los que de verdad pide en su primer segundo), lo que suma cada vista que va aparte, las letras y todo como viaja en el ejecutable | Chrome | 4 s |
| `contraste` | Cada texto de 39 pantallas y de 8 cosas que se abren encima contra el fondo que de verdad tiene detrás, tal cual y como si el ratón estuviera encima; de noche y de día, esmerilado y sólido (WCAG AA) | Chrome | 40 s |
| `desbordes` | 48 estados, con lo que se pliega ya abierto, a 900 y a 1280 px: lo que se sale desde 3 px, se corta, se aprieta hasta no leerse o se recorre de lado | WebKit y Chrome | 35 s |
| `teclas` | 55 guiones con teclas y ratón de verdad: cada atajo de la hoja, Esc, la fila, detener, los adjuntos, deshacer, marcar como no vista | WebKit y Chrome | 50 s |
| `movimiento` | Trabajo por cuadro de los paneles; lo que brinca cada una de 19 cosas al abrirse o cerrarse; el renglón que lees al mover un panel y mientras haces otras 12 cosas (abrir un paso con el ratón o el teclado, mandar, escribir, que llegue texto, achicar la ventana); el empujón del texto que llega; qué se anima que no sea `transform` u `opacity`, y qué se sigue moviendo con «Reducido» | WebKit; las animaciones, Chrome | 75 s |
| `todo` | Las cinco | | 2 min 45 s |

Hace falta Node 22.18 o más nuevo, `npm install` y Chrome, Edge, Brave o Chromium (otro: `PILAS_NAVEGADOR=<ruta>`). WebKit solo corre en Mac y pide `swiftc` (`xcode-select --install`): se compila la primera vez. En Windows esa parte se salta y lo dice.

## El tope de peso

`npm run build` se detiene si lo que se pide al abrir no cabe en `TOPES`, en `vite.config.ts`. Solo ve lo que se importa sin esperar: un `import()` suelto en `App.tsx` o un `<script>` de `public/` los cacha `peso`, que cuenta lo que la ventana pidió.

## Cuando algo mejora

Baja su límite en `limites.mjs`: así el siguiente cambio no lo puede deshacer. Los brincos llevan uno por caso: con uno para todos, algo que pasaba de 5 a 50 px no se notaba.

## Los números

31 de diciembre de 2026, antes y después de cambiar la ventana entera. Antes es el commit 462c07a. MacBook Pro con M4 Pro (14 núcleos, 48 GB), macOS 27.2, pantalla a 100 Hz, Chrome 159, Node 22.22.

| | Antes | Ahora | Límite |
|---|---:|---:|---:|
| JS al abrir | 1,373.0 KB | 531.9 KB | 560 |
| CSS al abrir | 253.6 KB | 141.5 KB | 150 |
| Letras | 67.4 KB | 67.4 KB | 70 |
| Todo, con brotli 9 | 1,894.1 KB | 1,998.6 KB | 2,050 |
| Textos bajo el mínimo, tal cual y con el ratón encima | 134 y 385 | 0 y 0 | 0 y 0 |
| Los que quedan abajo en la peor décima parte de su fondo | 344 y 718 | 26 y 25 | 26 y 25 |
| Estados con algo fuera de lugar, a 900 y a 1280 px | 3 y 0 | 0 y 0 | 0 y 0 |
| Guiones de teclas que no pasan, de 55 | 48 | 0 | 0 |
| Trabajo por cuadro, menú y Ficha | 11 a 17 y 10 a 12 ms | 2 a 3 ms | 5 y 5 |
| Anchos en que se acomoda el texto mientras | 15 a 20 y 26 a 28 | 1 y 1 | 1 y 1 |
| Brinco al abrir o cerrar algo, en medio y peor (un turno largo) | 140 y 1,381 px | 11 a 16 y 76 a 151 px | |
| Cosas que brincan más que su límite, de 19 | 17 | 0 | 0 |
| Lo que se va tu renglón al abrir la Ficha, en medio y peor | 229 a 246 y 540 px | 0 y 19 px | 2 y 20 |
| Lo mismo con «Reducido» | 284 y 643 px | 0 y 1 px | 2 y 2 |
| Al recoger el menú o abrir una segunda conversación | 7 y 279 px | 0 y 1 px | 2 y 15 |
| Mientras haces otra cosa, lo peor de 12 | 439 px | 1 px | 2 |
| Empujón del texto que llega, en un cuadro | 115 px | 10 a 17 px | 25 |
| Animaciones que no son de `transform` ni `opacity` | 97 | 0 | 0 |
| Las que siguen moviendo algo con «Reducido» | 2 | 0 | 0 |

En la versión de antes, lo que no existía (un menú, un botón) cuenta como guion que no pasa, y los contrastes van sin el menú del permiso. Los 19 px del renglón son de una línea: con otro ancho, la letra que sigue la medida cae en el renglón de al lado.

## Para leerlos bien

- **Los cuadros dependen de la pantalla y de la carga.** A 60 Hz cada uno mueve más: los brincos y el empujón salen hasta dos tercios más grandes, y los límites ya lo cuentan. Lo que tarda un cuadro sí se compara entre pantallas. Con la computadora muy cargada, repite antes de creerle a un rojo de `movimiento`.
- **Los límites salieron de una Mac.** En Windows la letra es otra: compara contra una corrida de antes del cambio en esa misma máquina.
- **La página siempre cree que son las 12:40** (`pagina.js`): si no, las cifras cambian con lo que dice cada reloj.
- **Un cero vale porque algo pasó.** Lo que no se halla, lo que truena y lo que al picarlo no hace nada salen como falla, nunca como cero. Si el navegador se atora, se abre otro y el caso se repite una vez.
- Para otro guion de `teclas`, copia uno: `es(qué, vale, esperado)`, y `manos` trae lo que se pregunta y se hace a cada rato. Un evento hecho con JS no cuenta como gesto y en WebKit un clic no le da el foco a un botón: por eso todo va con `v.clic` y `v.tecla`.
