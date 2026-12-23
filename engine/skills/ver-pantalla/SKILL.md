---
name: ver-pantalla
description: Úsalo cuando haya que ver cómo queda una página, un HTML o una app web, sea para enseñar un boceto, revisar un cambio visual o una falla que solo se ve en pantalla. La abre en un navegador sin ventana y saca PNG. No para controlar el navegador del usuario ni para leer el texto de un sitio.
---

# Ver una pantalla de verdad

Leer el código no dice cómo se ve. `captura.mjs` abre la página en un Chrome, Edge o Brave sin ventana, con un perfil temporal (nunca toca el del usuario), y contesta un JSON con las capturas, los errores de la consola, las peticiones que fallaron y lo que se desborda a lo ancho.

```
node "<carpeta de este skill>/captura.mjs" <url o archivo.html> --out <carpeta> --size 1280x800,390x844
```

Opciones: `--full` (la página completa), `--dark`, `--wait 1500` (milisegundos extra si tarda en pintar), `--scale 1`, `--plan pasos.json`.

Para llegar a un estado (un menú abierto, un formulario con error), un plan:

```json
[{"click": "#abrir"}, {"wait": 300}, {"shot": "menu"}, {"click": "input[name=correo]"}, {"type": "mal"}, {"shot": "error"}]
```

`{"eval": "js"}` devuelve su resultado en `values`: sirve para medir (`document.querySelector(".x").getBoundingClientRect().width`).

## Pasos

1. Ubica qué abrir. Si es una app con servidor, usa el que ya esté corriendo; si no hay, pregunta antes de levantar uno. Un boceto va en un solo HTML con sus estilos adentro.
2. Captura al menos en un tamaño de escritorio y uno angosto. Con datos difíciles si puedes: nombres largos, listas vacías, muchos renglones.
3. **Mira cada PNG con `read`** antes de decir que quedó. Revisa texto cortado, cosas encimadas, márgenes disparejos y que sea la pantalla que querías.
4. `console`, `failed` y `overflow` deben salir vacíos, o explica por qué no.
5. Corrige lo roto y captura otra vez. Lo que es cuestión de gusto, enséñalo y que decida el usuario.
6. Da las rutas completas de los PNG.

## Trampas

- Una captura en blanco con salida 0 casi siempre es un error en `console`, o que faltó `--wait`.
- `document.hasFocus()` es falso sin ventana: lo que solo corre con la ventana al frente parece no funcionar.
- Una página que pide sesión se ve como su pantalla de entrada. No escribas contraseñas: pide al usuario otra forma de verla.
- Las capturas no van al repositorio salvo que las pidan.
