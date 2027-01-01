// Va antes que la app: deja la apariencia que pide la dirección y pone a mano lo que usan las medidas dentro de la página.
(() => {
  const q = new URLSearchParams(location.search);
  localStorage.clear();
  localStorage.setItem("pilas-aspecto-2", JSON.stringify({ theme: q.get("tema") ?? "night", glass: q.get("vidrio") ?? "frost", motion: q.get("mov") ?? "full" }));
  localStorage.setItem("pilas.onboarding.dismissed", "1");

  // Siempre es la misma hora: si no, las cifras cambian con lo que dice cada reloj de la pantalla.
  const D = Date, antes = D.now() - new D(2026, 11, 30, 12, 40);
  window.Date = new Proxy(D, { construct: (_, con) => (con.length ? new D(...con) : new D(D.now() - antes)), get: (_, k) => (k === "now" ? () => D.now() - antes : D[k]) });

  /** Lo que truena: una vista rota queda vacía, y en lo vacío todo cabe y todo se lee (`reparte` lo cuenta como falla). */
  window.truenos = [];
  const trueno = (x) => /ResizeObserver/.test(x) || truenos.push(x);
  addEventListener("error", (e) => trueno(e.message));
  addEventListener("unhandledrejection", (e) => trueno(`promesa sin atender: ${e.reason?.message ?? e.reason}`));
  console.error = (...a) => trueno(a.join(" "));

  /** Los que se ven (sin las copias que van saliendo). `re`, por su nombre accesible o su texto. */
  window.todos = (sel, re = "") => [...document.querySelectorAll(sel)].filter((e) => e.getClientRects().length && !e.closest(".ghost, .se-va") && new RegExp(re, "i").test(`${e.getAttribute("aria-label") ?? ""} ${e.textContent}`));
  window.busca = (sel, re, n = 0) => todos(sel, re).at(n);
  /** Como `busca`, pero si no está, truena: lo que no se halló no se puede dar por medido. */
  window.halla = (...q) => { const e = busca(...q); if (!e) throw new Error(`no está ${q.filter(Boolean).join(" · ")}`); return e; };
  /** La letra de la conversación `S` que se ve a una de esas alturas: regresa cómo preguntar por dónde va. Por su lugar en el texto, no
   *  con un `Range` guardado: si React vuelve a escribir el párrafo, se encoge. */
  window.letra = (S, alturas) => {
    const { left } = S.querySelector(".conv-col").getBoundingClientRect(), r = document.createRange();
    for (const alto of alturas) for (const x of [60, 110, 160, 240, 320]) {
      const c = document.caretRangeFromPoint(left + x, alto), n = c?.startContainer;
      if (!(n instanceof Text) || !S.contains(n) || n.data.trim().length < 2) continue;
      const i = Math.min(c.startOffset, n.length - 1), donde = () => (r.setStart(n, i), r.setEnd(n, i + 1), r.getBoundingClientRect()), b = donde();
      if (b.height && b.top < alto + 10 && b.bottom > alto - 10) return () => donde().top; // WebKit contesta con el texto más cercano aunque ahí no haya ninguno
    }
  };
  window.pausa = (ms) => new Promise((r) => setTimeout(r, ms));
  /** Con el cuadro ya pintado: un mensaje mandado desde requestAnimationFrame llega después de pintar. */
  window.pintado = () => new Promise((r) => requestAnimationFrame((t) => { const c = new MessageChannel(); c.port1.onmessage = () => r(t); c.port2.postMessage(0); }));
})();
