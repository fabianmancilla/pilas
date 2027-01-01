<p align="center">
  <img src="public/pilas.svg" width="96" alt="Logotipo de Pilas: ¡ y ! dibujados como dos pilas">
</p>

<h1 align="center">Pilas</h1>

<p align="center">
  Un asistente para tu computadora que trabaja por ti en las carpetas de tus proyectos.<br>
  Le pides algo en español, lo hace con la inteligencia artificial que tú elijas<br>
  y te enseña qué cambió antes de que lo aceptes.
</p>

<p align="center">
  <a href="#qué-puede-hacer">Qué puede hacer</a> ·
  <a href="#cómo-probarlo">Cómo probarlo</a> ·
  <a href="#preguntas-frecuentes">Preguntas frecuentes</a> ·
  <a href="docs/DESARROLLO.md">Para desarrolladores</a>
</p>

> [!NOTE]
> **Pilas está en desarrollo.** Todavía no hay descarga: se prepara en tu computadora con
> [cuatro pasos](#cómo-probarlo). Funciona en Windows; en macOS ya corre lo principal y algunas partes se
> siguen adaptando.

## ¿Qué es?

Pilas es una app de escritorio. Abres un proyecto (una carpeta con código, documentos o lo que tengas), le
escribes lo que necesitas y Pilas se pone a trabajar: lee los archivos, hace los cambios, corre lo que haga
falta y te avisa cuando termina o cuando necesita algo de ti.

Nada pasa a escondidas. Ves cada paso, cada archivo que cambió y cómo cambió, y puedes deshacerlo. Puedes
tener varias tareas trabajando a la vez mientras sigues con lo tuyo: Pilas se queda en la bandeja del sistema
(en la barra de menús, en Mac) y solo te interrumpe cuando hace falta.

## Qué puede hacer

### Trabajar por ti

- Pídele tareas como se lo pedirías a una persona, desde la ventana o desde cualquier app con un atajo de
  teclado (**Ctrl+Alt+Espacio** en Windows, **⌘⇧Espacio** en Mac).
- Varias tareas a la vez (hasta 4, o las que elijas), en fila y con tus tareas siempre antes que las
  automáticas.
- Te avisa solo cuando te necesita: una pregunta, un permiso o algo que falló. Desde **Inicio** contestas ahí
  mismo, sin abrir cada tarea.

### Revisar antes de aceptar

- Cada intento muestra los archivos que cambió con sus diferencias (primero, los que más conviene leer) y las
  capturas.
- Puedes deshacer un intento completo o un solo archivo, pedir **otro intento** (con otro modelo, si quieres)
  o quedarte con el que más te guste.
- Si dos tareas tocan el mismo archivo, Pilas cuida que ninguna borre el trabajo de la otra.

### Hacer cosas solo, a su hora

- Las **rutinas** se programan escribiendo cuándo, como lo dirías: «cada lunes a las 9», «de lunes a viernes
  8:30», «el último viernes de cada mes».
- También se las puedes pedir en el chat: «revisa los pendientes todos los lunes a las 9». Pilas te enseña la rutina
  completa y la crea cuando dices que sí. Igual con las tareas («crea una tarea para…, y empiézala») y los proyectos:
  desde un proyecto maneja lo suyo; desde General, lo de cualquiera que nombres.
- Corren aunque la ventana esté cerrada. Por defecto solo pueden *mirar* (leer y revisar); si necesitan hacer
  algo más, te lo piden y tú decides.

### Planear contigo

- Una ruta por proyecto con hitos **Ahora**, **Siguiente** y **Después**.
- **Planifica conmigo**: le platicas tus ideas y te propone hitos y tareas que aplicas con un clic.
- Una revisión semanal (opcional) que te sugiere cómo seguir.

### Aprender con el uso

- Al terminar cada conversación, Pilas anota lo que aprendió y deja un resumen en el **Historial** del
  proyecto. Lo recuerda después, solo cuando viene al caso.
- Si repites un procedimiento, te puede proponer guardarlo como *skill* para la próxima vez; tú lo apruebas.
- Puedes ver, corregir o borrar todo lo que recuerda.

### Más que código

- Crea, edita y revisa archivos de **Word, Excel y PowerPoint**; con el Office que tengas instalado, también
  revisa cómo quedó cada página y recalcula las fórmulas.
- **Vista previa** en vivo de lo que va creando: páginas web, imágenes, diagramas, documentos, videos y apps que levanta en `localhost`; con sus versiones (comparar con la anterior), en una ventana aparte si quieres, y «Señalar» algo de la página para decir qué cambiar.
- **Dictado por voz** que corre en tu computadora.
- Puede **usar tu escritorio** (abrir apps, hacer clic, escribir), siempre con tu permiso.
- **Memoria** con su propia sección: ves qué sabe de ti y de cada proyecto, de dónde lo sacó y cómo lo usa;
  la corriges, le enseñas, la ves como mapa de temas y la llevas o traes (a otra Pilas, a un `AGENTS.md` o
  `CLAUDE.md`, o a la memoria de MCP). Se cuida sola: cada proyecto tiene su cuaderno con lo más probado,
  lo que dejó de ayudar o cita archivos que ya no existen deja de usarse y te lo dice, y en sus ratos libres
  Pilas te propone unir, ordenar y aprender de tus conversaciones (nada cambia sin ti). Lo que aprende después
  de leer algo de internet espera tu visto bueno (puedes confiar en tus sitios de siempre) y una tarea puede ir
  sin memoria.

## Tú eliges quién hace el trabajo

| Opción | Cómo se conecta |
|---|---|
| Proveedores de IA de pago por uso | Pegas tu llave en Pilas: Anthropic, OpenAI, Google, OpenRouter, z.ai, DeepSeek, Moonshot, Mistral, xAI o Groq. |
| Tu cuenta o suscripción | «Iniciar sesión» con ChatGPT/Codex, GitHub Copilot, Kimi Code, xAI, OpenRouter o Meta. |
| Claude Code y Codex | Si ya los tienes instalados y con tu sesión iniciada, Pilas les puede pasar la tarea completa. Los modelos nuevos de Claude aparecen solos, sin actualizar nada. |
| Modelos en tu computadora | Con LM Studio u Ollama, o con el motor propio de Pilas (por ahora en Macs con Apple Silicon y en PCs con Ryzen AI Max). |
| Tus propios agentes | Los describes en una frase, los pruebas con varios modelos a la vez y los usas en cualquier tarea. |

Junto al modelo eliges **cuánto razona** (bajo, alto, máximo…): solo aparecen los niveles que de verdad cambian
algo en ese modelo, cada modelo tiene su predeterminado (Equipo › Modelos) y puedes cambiarlo a mitad de la
tarea, en el proyecto o en una rutina.

## Tus datos se quedan contigo

- Pilas guarda todo en tu computadora, en la carpeta `.pilas` de tu usuario: proyectos, conversaciones,
  memoria y llaves.
- Tus proyectos y tareas se respaldan solos en `.pilas/backups`: una copia cada día, aunque no cierres Pilas, y otra
  antes de que una versión nueva cambie cómo se guardan.
- Lo que escribes en una tarea solo viaja a los proveedores de IA que tú conectaste. Si solo usas modelos en
  tu computadora, nada sale de tu equipo.
- Un **guardián** revisa cada acción antes de hacerla. En el modo normal (*seguro*) te pide permiso para lo
  delicado: borrar muchos archivos, publicar con git, instalar programas, tocar contraseñas o llaves y
  escribir fuera del proyecto. Hay un modo *estricto*, que pregunta todo, y uno *auto*, que no pregunta.
- La primera vez que hacen falta, Pilas descarga algunas piezas de su fuente oficial: el modelo de la
  memoria, la herramienta para usar el escritorio y el motor de modelos locales (estos dos, comprobando su
  huella digital).

## Cómo probarlo

Todavía no hay descarga, así que Pilas se prepara en tu computadora. Solo la primera vez tarda unos
minutos.

**1. Instala lo necesario**

- [Node.js](https://nodejs.org) 22.18 o más nuevo.
- [Rust](https://rustup.rs).
- [Git](https://git-scm.com).
- En Windows: [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) con
  «Desarrollo para el escritorio con C++». En macOS (14.4 o más nuevo): las herramientas de Xcode
  (`xcode-select --install` en la Terminal).

No te preocupes si falta algo: en el paso 3, Pilas lo revisa y te dice qué instalar y cómo.

**2. Descarga Pilas**

```sh
git clone https://github.com/fabianmancilla/pilas.git
cd pilas
```

**3. Prepara todo**

```sh
npm run setup
```

**4. Abre Pilas**

```sh
npm run tauri dev
```

La primera vez compila (unos minutos); las siguientes abre en segundos.

**Ya adentro:** ve a **Equipo › Modelos** y conecta un proveedor, ya sea pegando tu llave o con «Iniciar
sesión». Si ya usas Claude Code o Codex en esta computadora, Pilas los encuentra sola. Después, elige
una carpeta en **Agregar proyecto** y escríbele tu primera tarea.

## Atajos útiles

| Atajo | Qué hace |
|---|---|
| Ctrl+K | Nueva tarea, o buscar en tareas y conversaciones |
| Ctrl+Alt+Espacio (⌘⇧Espacio en Mac) | Captura rápida desde cualquier app |
| Ctrl+B | Menú completo o solo sus íconos |
| Ctrl+Z | Deshace lo del último aviso con «Deshacer» |
| Alt+← / Alt+→ (⌥⌘← / ⌥⌘→ en Mac) | Atrás y adelante |

## Preguntas frecuentes

**¿Cuánto cuesta?**
Pilas es gratis y de código abierto. Pagas solo al proveedor de IA que uses, según tu plan, y Pilas te
muestra cuánto lleva cada tarea cuando el proveedor cobra por uso. Con modelos en tu computadora no hay
costo extra.

**¿Necesito saber programar?**
Para usarlo, no: le escribes en español y revisas lo que hizo. Para prepararlo hoy, basta con seguir los
cuatro pasos de arriba, que son copiar y pegar. Está pensado sobre todo para proyectos de software y
documentos.

**¿Qué pasa si hace algo que no quería?**
Cada cambio queda registrado con una copia durante 30 días, así que puedes deshacerlo. Si después cambiaste
esa misma parte del archivo, Pilas no la toca y te dice por qué.

**¿Funciona sin internet?**
Con un modelo en tu computadora, sí: las tareas, la memoria y el dictado corren en tu equipo (después de
las descargas de la primera vez).

**¿Dónde quedan mis llaves?**
Solo en tu computadora. Pilas las prueba al conectarlas y «Quitar llave» las borra.

## Qué sigue

- Instaladores para Windows y macOS, para no tener que compilar.
- Firma digital y actualizaciones automáticas.
- Terminar de adaptar Pilas a macOS.

## Para desarrolladores

La guía técnica (arquitectura, pruebas, decisiones y estado por fases) está en
[docs/DESARROLLO.md](docs/DESARROLLO.md). Los documentos de diseño y los planes viven en [docs/](docs/).

## Licencia

[MIT](LICENSE). Pilas funciona sobre [Pi](https://github.com/earendil-works/pi), un motor de agentes de
código abierto. El skill de Office incluye código de Nous Research, también bajo licencia MIT
([`engine/skills/office/NOTICE.md`](engine/skills/office/NOTICE.md)).
