/*
 * Auditoría de responsividad: recorre el DOM de la ventana y lista lo que se desborda, lo que queda
 * cortado y lo que no se alcanza. Corre en la página (sin dependencias); la usa
 * scripts/ui/responsivo/auditar.mjs, pero también se puede pegar en la consola de las herramientas de
 * desarrollo: `auditarResponsivo()` devuelve `{ vista, hallazgos }`.
 *
 * Tipos de hallazgo:
 *  - doc-scroll-x: la ventana entera tiene desplazamiento horizontal.
 *  - desborda: el contenido sale de su caja (overflow visible y scrollWidth > clientWidth).
 *  - recortado: un elemento queda fuera del contenedor que lo recorta (overflow hidden/clip) y no se ve completo.
 *  - corte-sin-elipsis: texto cortado por overflow hidden sin «…».
 *  - elipsis-sin-title: texto con «…» que no dice el texto completo (title/aria-label propio o de un ancestro cercano).
 *  - scroll-x: un contenedor con desplazamiento horizontal (en <pre>/tablas se marca `intencional`).
 *  - scroll-doble: un contenedor con desplazamiento vertical dentro de otro que también lo tiene.
 *  - inalcanzable: un control queda fuera de la ventana y nada se desplaza para llegar a él.
 *  - encimados: dos controles se tapan entre sí.
 *  - columna-angosta: texto en una columna de menos de 90 px que se parte en muchas líneas.
 *  - panel-corto: un panel o lista de desplazamiento que no llega al fondo de su contenedor y aun así corta.
 */
(function (root) {
  const TOL = 1;

  function sel(el) {
    if (!el || el === document.documentElement) return "html";
    const part = (e) => {
      let s = e.tagName.toLowerCase();
      if (e.id && !/^radix-|:/.test(e.id)) s += `#${e.id}`; // los ids generados cambian en cada vista
      const cls = [...e.classList].filter((c) => !/^(is-|on$|no-anim)/.test(c)).slice(0, 3);
      if (cls.length) s += `.${cls.join(".")}`;
      return s;
    };
    const parts = [];
    let e = el;
    for (let i = 0; e && e !== document.body && i < 4; i++, e = e.parentElement) parts.unshift(part(e));
    return parts.join(" > ");
  }

  const cssCache = new Map();
  const cs = (el) => {
    let c = cssCache.get(el);
    if (!c) {
      c = getComputedStyle(el);
      cssCache.set(el, c);
    }
    return c;
  };

  /** Se ve: con caja, sin `display:none`/`visibility:hidden`, ni opacidad 0 acumulada, ni dentro de `inert`. */
  function visible(el) {
    if (el.closest("[inert], [aria-hidden='true']")) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
      const c = cs(e);
      if (c.display === "none" || c.visibility === "hidden" || Number(c.opacity) < 0.05) return false;
    }
    return true;
  }

  const clips = (c) => /hidden|clip|auto|scroll/.test(c.overflowX) || /hidden|clip|auto|scroll/.test(c.overflowY);
  const scrollsY = (el) => /auto|scroll/.test(cs(el).overflowY) && el.scrollHeight > el.clientHeight + TOL;
  const scrollsX = (el) => /auto|scroll/.test(cs(el).overflowX) && el.scrollWidth > el.clientWidth + TOL;
  /** La ventana muestra el texto completo de cualquier elipsis al pasar el ratón (src/ui/tooltip.ts). */
  const autoTip = () => document.documentElement.dataset.tipAuto === "1";
  const titled = (el) => {
    if (autoTip()) return true;
    for (let e = el, i = 0; e && i < 4; e = e.parentElement, i++) if (e.getAttribute("title") || e.getAttribute("aria-label") || e.dataset.tip) return true;
    return false;
  };
  /** La parte de la caja que se ve: recortada por la ventana y por cada ancestro que recorta (sin contar
   *  los que solo se desplazan si `soloFijos`). */
  function visRect(el, soloFijos = false) {
    const r = el.getBoundingClientRect();
    let L = Math.max(r.left, 0), T = Math.max(r.top, 0), R = Math.min(r.right, innerWidth), B = Math.min(r.bottom, innerHeight);
    if (soloFijos) ({ left: L, top: T, right: R, bottom: B } = r);
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const c = cs(p);
      if (!clips(c)) continue;
      if (soloFijos && (/auto|scroll/.test(c.overflowX) || /auto|scroll/.test(c.overflowY))) continue;
      const pr = p.getBoundingClientRect();
      if (!/visible/.test(c.overflowX)) (L = Math.max(L, pr.left)), (R = Math.min(R, pr.right));
      if (!/visible/.test(c.overflowY)) (T = Math.max(T, pr.top)), (B = Math.min(B, pr.bottom));
    }
    return { left: L, top: T, right: R, bottom: B, width: Math.max(0, R - L), height: Math.max(0, B - T) };
  }
  /** ¿Qué se sale de la caja? Solo cuenta un descendiente que SE VE y que no es un sangrado a propósito
   *  (margen negativo: el fondo al pasar el ratón llega a la orilla). Lo que solo sale por un pseudo-elemento
   *  (anillos, sombras) o lo invisible (etiquetas del menú en íconos, con opacidad 0) no cuenta. */
  function spills(el) {
    const r = el.getBoundingClientRect();
    const neg = (k) => {
      for (let e = k; e && e !== el; e = e.parentElement) if (parseFloat(cs(e).marginRight) < 0 || parseFloat(cs(e).marginLeft) < 0) return true;
      return false;
    };
    for (const k of el.querySelectorAll("*")) {
      if (k instanceof SVGElement) continue;
      const kr = visRect(k, true); // lo recortado por una caja de adentro (una miniatura) no se sale
      if (kr.right <= r.right + 1 || kr.width < 1) continue;
      if (neg(k) && kr.right <= r.right + 16) continue;
      if (visible(k)) return true;
    }
    return false;
  }
  const text = (el) => (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 70);
  const ownText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const CONTROL = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=tab], [role=menuitem], [role=radio], summary";

  function auditarResponsivo() {
    cssCache.clear();
    const W = innerWidth;
    const Hh = innerHeight;
    const out = [];
    const intencionales = [];
    const add = (tipo, el, extra = {}) => out.push({ tipo, selector: sel(el), texto: el === document.documentElement ? "" : text(el), ...extra });
    const de = document.documentElement;
    if (de.scrollWidth > de.clientWidth + TOL) add("doc-scroll-x", de, { ancho: de.clientWidth, contenido: de.scrollWidth });
    if (de.scrollHeight > de.clientHeight + TOL && cs(document.body).overflowY !== "hidden") add("doc-scroll-y", de, { alto: de.clientHeight, contenido: de.scrollHeight });

    const all = [...document.body.querySelectorAll("*")].filter((el) => !/^(SCRIPT|STYLE|svg|path|g|circle|rect|line|polyline|polygon|BR|OPTION|defs|use|title)$/i.test(el.tagName) && !(el instanceof SVGElement));
    const shown = all.filter(visible);
    const shownSet = new Set(shown);

    for (const el of shown) {
      const c = cs(el);
      const r = el.getBoundingClientRect();
      const sw = el.scrollWidth;
      const cw = el.clientWidth;
      // 1) Contenido que se sale de su caja sin recorte (se encima con lo de al lado).
      if (!clips(c) && cw > 0 && sw > cw + TOL && c.display !== "inline" && !/^(PRE|CODE|TABLE|IMG|IFRAME|INPUT|TEXTAREA|SELECT)$/.test(el.tagName) && spills(el)) {
        out.push({ tipo: "desborda", selector: sel(el), texto: text(el), ancho: cw, contenido: sw, _el: el });
      }
      // 2) Texto cortado por overflow hidden: con o sin «…».
      if (/hidden|clip/.test(c.overflowX) && cw > 2 && sw > cw + TOL && ownText(el)) {
        if (c.textOverflow === "ellipsis") {
          if (!titled(el)) add("elipsis-sin-title", el, { ancho: cw, contenido: sw });
        } else if (c.whiteSpace === "nowrap" || c.whiteSpace === "pre") {
          add("corte-sin-elipsis", el, { ancho: cw, contenido: sw });
        }
      }
      // 3) Desplazamiento horizontal.
      if (scrollsX(el)) {
        const intencional = !!el.closest("pre, table, .table-wrap, .md-table, .diff, .pv-code, .tabs, .pv-stage, .code") || /^(PRE|TABLE)$/.test(el.tagName) || !!el.querySelector(":scope > pre, :scope > table");
        // Lo ancho que se desplaza en su propia caja (código, tablas) es a propósito: aparte, sin contar.
        if (intencional) intencionales.push({ tipo: "scroll-x", selector: sel(el), ancho: cw, contenido: sw });
        else add("scroll-x", el, { ancho: cw, contenido: sw });
      }
      // 4) Barras dobles: un contenedor que se desplaza dentro de otro que también.
      if (scrollsY(el) && el.tagName !== "TEXTAREA") {
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          if (scrollsY(p) && shownSet.has(p)) {
            add("scroll-doble", el, { alto: el.clientHeight, contenido: el.scrollHeight, contenedor: sel(p) });
            break;
          }
        }
      }
      // 5) Recortado por su contenedor (solo hojas con texto o controles).
      if ((ownText(el) || el.matches(CONTROL)) && r.width > 0) {
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const pc = cs(p);
          if (!clips(pc)) continue;
          const pr = p.getBoundingClientRect();
          const scrollable = /auto|scroll/.test(pc.overflowX) || /auto|scroll/.test(pc.overflowY);
          if (scrollable) break; // se alcanza desplazando
          const outX = r.right > pr.right + 2 || r.left < pr.left - 2;
          // Un recorte de alto a propósito (max-height con «Ver todo», line-clamp) no cuenta.
          const outY = (r.bottom > pr.bottom + 2 || r.top < pr.top - 2) && pc.maxHeight === "none" && pc.webkitLineClamp === "none";
          if ((outX && /hidden|clip/.test(pc.overflowX)) || (outY && /hidden|clip/.test(pc.overflowY))) {
            // La elipsis ya se reporta arriba; aquí, lo que queda fuera de la caja del padre.
            const vis = Math.max(0, Math.min(r.right, pr.right) - Math.max(r.left, pr.left)) * Math.max(0, Math.min(r.bottom, pr.bottom) - Math.max(r.top, pr.top));
            const frac = vis / (r.width * r.height);
            const ell = pc.textOverflow === "ellipsis" && /nowrap|pre/.test(pc.whiteSpace);
            if (frac < 0.98 && ell && frac > 0.02) {
              // Cortado con «…» por su contenedor: basta con que diga el texto completo al pasar el ratón.
              if (!titled(p)) add("elipsis-sin-title", p, { ancho: p.clientWidth, contenido: p.scrollWidth });
            } else if (frac < 0.98) add("recortado", el, { ancho: Math.round(r.width), visible: `${Math.round(frac * 100)} %`, contenedor: sel(p) });
          }
          break;
        }
      }
      // 6) Controles fuera de la ventana que nada desplaza.
      if (el.matches(CONTROL)) {
        const fr = visRect(el, true);
        const outR = fr.width > 0 && (fr.left > W - 4 || fr.right > W + 2);
        const outB = fr.height > 0 && (fr.top > Hh - 4 || fr.bottom > Hh + 2);
        if (outR || outB) {
          let reach = false;
          for (let p = el.parentElement; p; p = p.parentElement) {
            if ((outB && scrollsY(p)) || (outR && scrollsX(p))) {
              reach = true;
              break;
            }
          }
          if (!reach && !(outB && de.scrollHeight > de.clientHeight + TOL && cs(document.body).overflowY !== "hidden")) add("inalcanzable", el, { x: Math.round(r.left), y: Math.round(r.top), ancho: Math.round(r.width) });
        }
      }
      // 7) Columna angosta que parte el texto.
      if (ownText(el) && r.width > 0 && r.width < 90 && c.display !== "inline") {
        const lh = parseFloat(c.lineHeight) || parseFloat(c.fontSize) * 1.3;
        if (r.height / lh > 3.5 && text(el).length > 12) add("columna-angosta", el, { ancho: Math.round(r.width), lineas: Math.round(r.height / lh) });
      }
    }

    // 8) Controles encimados (no anidados, no del mismo grupo de radio/segmento).
    const ctrls = shown.filter((el) => el.matches(CONTROL) && !el.closest(".pop-menu, [role=menu], [role=listbox]")).map((el) => ({ el, r: visRect(el) }))
      .filter((x) => x.r.width > 2 && x.r.height > 2)
      // Solo lo que se puede tocar: lo tapado por un diálogo o una capa encima no cuenta.
      .filter((x) => {
        const t = document.elementFromPoint(x.r.left + x.r.width / 2, x.r.top + x.r.height / 2);
        const layer = t?.closest(".palette-overlay, [role=dialog], [role=alertdialog], [aria-modal=true]");
        return !layer || layer.contains(x.el);
      });
    for (let i = 0; i < ctrls.length; i++) {
      for (let j = i + 1; j < ctrls.length; j++) {
        const a = ctrls[i];
        const b = ctrls[j];
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        const ix = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
        const iy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
        if (ix > 3 && iy > 3) {
          // ¿El de encima tapa al otro? (lo que se ve en su centro)
          const cx = Math.max(a.r.left, b.r.left) + ix / 2;
          const cy = Math.max(a.r.top, b.r.top) + iy / 2;
          const top = document.elementFromPoint(cx, cy);
          if (top && (a.el.contains(top) || b.el.contains(top))) {
            out.push({ tipo: "encimados", selector: sel(a.el), texto: text(a.el), con: sel(b.el), conTexto: text(b.el), area: Math.round(ix * iy) });
          }
        }
      }
    }

    // 9) Paneles/listas que cortan su contenido sin llegar al fondo del contenedor que los aloja.
    for (const el of shown) {
      if (!scrollsY(el)) continue;
      const r = el.getBoundingClientRect();
      const p = el.parentElement;
      if (!p) continue;
      const pr = p.getBoundingClientRect();
      if (pr.bottom - r.bottom > 48 && pr.bottom <= Hh + 2 && cs(el).maxHeight !== "none") add("panel-corto", el, { alto: Math.round(r.height), hueco: Math.round(pr.bottom - r.bottom), maxHeight: cs(el).maxHeight });
    }
    for (const id of [".nav-panel", ".now-panel", ".main"]) {
      const el = document.querySelector(`.app > ${id}`);
      if (!el || !visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.bottom < Hh - 2) add("panel-corto", el, { alto: Math.round(r.height), hueco: Math.round(Hh - r.bottom) });
    }

    // «desborda» se marca en cada ancestro del que se sale: queda solo el más hondo (la causa).
    const over = out.filter((h) => h.tipo === "desborda");
    if (over.length) {
      const els = new Set(shown.filter((el) => over.some((h) => h._el === el)));
      for (const h of over) if ([...els].some((e) => e !== h._el && h._el.contains(e))) h._drop = true;
    }
    for (let i = out.length - 1; i >= 0; i--) if (out[i]._drop) out.splice(i, 1);
    for (const h of out) delete h._el;

    // Repetidos (filas de una lista): uno por selector y tipo, con cuántas veces.
    const seen = new Map();
    for (const h of out) {
      const k = `${h.tipo}|${h.selector}`;
      const prev = seen.get(k);
      if (prev) prev.veces++;
      else seen.set(k, { ...h, veces: 1 });
    }
    // Medidas para comparar antes y después: lo que le queda a la vista central y a la conversación.
    const px = (q, k) => {
      const e = document.querySelector(q);
      return e && visible(e) ? Math.round(e.getBoundingClientRect()[k]) : null;
    };
    const medidas = { main: px(".app > .main", "width"), conversacion: px(".conv-scroll", "height"), conversacionAncho: px(".conv-scroll", "width") };
    return { vista: { ancho: W, alto: Hh }, medidas, hallazgos: [...seen.values()], intencionales };
  }

  root.auditarResponsivo = auditarResponsivo;
})(typeof window !== "undefined" ? window : globalThis);
