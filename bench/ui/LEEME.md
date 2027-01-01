# Medir la ventana

Cuánto pesa, si se lee, si cabe, si el teclado hace lo que debe y qué brinca. Abre la interfaz de verdad con un Rust de mentiras y datos de ejemplo: no toca tus datos, no gasta modelos, no abre ventanas ni te quita el foco.

```sh
node bench/ui/medir.mjs peso                      # contra lo de hoy: nada puede empeorar
node bench/ui/medir.mjs todo --final              # contra adonde se llega
node bench/ui/medir.mjs teclas --solo imagen      # solo los guiones que lo dicen en su nombre
node bench/ui/medir.mjs contraste --raiz ../otra  # otra copia: la carpeta que tiene `src/`
```

Sale con 1 si algo pasó de su límite (`limites.mjs`), con 2 si no midió nada, y deja el detalle en `bench/ui/.work/<medida>-<carpeta>.txt`, fuera de git: qué texto, qué pantalla, qué guion y qué esperaba.

| Medida | Qué mide | Dónde | Tarda |
|---|---|---|---|
| `peso` | JS y CSS que se piden al abrir, lo que suma cada vista que va aparte, las letras y todo como viaja en el ejecutable | sin navegador | 2 s |
| `contraste` | Cada texto de 39 pantallas contra el fondo que de verdad tiene detrás, de noche y de día, esmerilado y sólido (WCAG AA) | Chrome | 20 s |
| `desbordes` | 47 estados, con lo que se pliega ya abierto, a 900 y a 1280 px: lo que se sale, se corta o se recorre de lado | WebKit y Chrome | 35 s |
| `teclas` | 30 guiones con teclas y ratón de verdad: Esc, la fila, los adjuntos, deshacer, marcar como no vista | WebKit y Chrome | 35 s |
| `movimiento` | Trabajo por cuadro de los paneles, brincos al abrir y cerrar, el renglón que lees, el empujón del texto que llega; qué se anima que no sea `transform` u `opacity`, y qué se sigue moviendo con «Reducido» | WebKit; las animaciones, Chrome | 65 s |
| `todo` | Las cinco | | 2 min 15 s |

Hace falta Node 22.18 o más nuevo, `npm install` y Chrome, Edge, Brave o Chromium (otro: `PILAS_NAVEGADOR=<ruta>`). WebKit solo corre en Mac y pide `swiftc` (`xcode-select --install`): se compila la primera vez. En Windows esa parte se salta y lo dice.

## El tope de peso

`npm run build` se detiene si lo que se pide al abrir no cabe en `TOPES`, en `vite.config.ts`. `META`, junto, es adonde se llega al partir las vistas: ese paso baja `TOPES` a esos números.

## Cuando un paso mejora algo

Baja su límite en `limites.mjs`, en `hoy`: así el siguiente no lo puede deshacer. En `teclas`, quita de `todavia` los guiones que ya pasan; el detalle dice cuáles («YA PASA»). Al final `hoy` y `final` son iguales y se queda uno.

## Los números

31 de diciembre de 2026. Hoy es el commit 462c07a; la propuesta, la maqueta aprobada. MacBook Pro con M4 Pro (14 núcleos, 48 GB), macOS 27.2, pantalla a 100 Hz, Chrome 159, Node 22.22.

| | Hoy | Límite | Propuesta | Límite final |
|---|---:|---:|---:|---:|
| JS al abrir | 1,373.0 KB | 1,400 | 531.7 KB | 560 |
| CSS al abrir | 253.6 KB | 260 | 141.8 KB | 150 |
| Letras | 67.4 KB | 70 | 67.4 KB | 70 |
| Todo, con brotli 9 | 1,894.1 KB | 2,050 | 1,995.2 KB | 2,050 |
| Textos bajo el mínimo | 134 | 136 | 0 | 0 |
| Textos bajo el mínimo en la peor décima parte de su fondo | 346 | 350 | 28 | 29 |
| Estados con algo fuera de lugar, a 900 y a 1280 px | 1 y 0 | 1 y 0 | 0 y 0 | 0 y 0 |
| Guiones de teclas que no pasan, de 30 | 27 | 27 | 0 | 0 |
| Trabajo por cuadro, menú y Ficha | 12 a 17 y 10 a 12 ms | 20 y 18 | 2 a 3 ms | 5 y 5 |
| Anchos en que se acomoda el texto mientras | 15 a 20 y 26 a 28 | 22 y 30 | 1 y 1 | 1 y 1 |
| Brinco al abrir o cerrar algo, en medio y peor | 116 a 130 y 392 px | 140 y 400 | 11 a 14 y 181 px* | 30 y 85 |
| Lo mismo al abrir un turno largo | 1,381 px | 1,450 | 101 a 131 px | 300 |
| Lo que se va tu renglón al abrir la Ficha | 229 a 246 y 540 px | 260 y 550 | 0 y 1 px | 2 y 20 |
| Lo mismo con «Reducido» | 284 y 643 px | 300 y 650 | 0 y 1 px | 2 y 2 |
| Al recoger el menú o abrir una segunda conversación | 7 y 279 px | 10 y 285 | 0 y 1 px | 2 y 15 |
| Empujón del texto que llega, en un cuadro | 115 px | 120 | 11 a 15 px | 25 |
| Animaciones que no son de `transform` ni `opacity` | 94 | 100 | 0 | 0 |
| Las que siguen moviendo algo con «Reducido» | 2 | 2 | 0 | 0 |

\* La propuesta trae un brinco de verdad que no se había visto: al descartar una idea en Skills con otra debajo, el renglón «1 idea más espera…» salta 181 px porque le falta `data-flip`. Con él son 23, y lo peor de todo lo demás, 38 a 47.

## Para leerlos bien

- **Los cuadros dependen de la pantalla y de la carga.** A 60 Hz cada uno mueve más: los brincos y el empujón salen hasta dos tercios más grandes, y los límites ya lo cuentan. Lo que tarda un cuadro sí se compara entre pantallas. Con la computadora muy cargada, repite antes de creerle a un rojo de `movimiento`.
- **Los límites salieron de una Mac.** En Windows la letra es otra: compara contra una corrida de antes del cambio en esa misma máquina.
- **La página siempre cree que son las 12:40** (`pagina.js`): si no, las cifras cambian con lo que dice cada reloj.
- **Un cero vale porque algo pasó.** Lo que no se halla, lo que truena y lo que al picarlo no hace nada salen como falla, nunca como cero. Si el navegador se atora, se abre otro y el caso se repite una vez.
- Para otro guion de `teclas`, copia uno: `es(qué, vale, esperado)`, y `manos` trae lo que se pregunta y se hace a cada rato. Un evento hecho con JS no cuenta como gesto y en WebKit un clic no le da el foco a un botón: por eso todo va con `v.clic` y `v.tecla`.
