import { useLayoutEffect, type RefObject } from "react";

/** Las cajas donde escribes crecen solas con `field-sizing` (components.css). En macOS anterior a 26.2 no lo hay: se miden. */
const needed = () => !CSS.supports("field-sizing", "content");
export function useTall(box: RefObject<HTMLTextAreaElement | null>, text: string) {
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !needed()) return;
    el.style.height = "0";
    el.style.height = `${el.scrollHeight}px`; // de aquí a sus límites, el estilo
  }, [box, text]);
}
