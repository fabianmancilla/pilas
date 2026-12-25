/** Claro u oscuro, a un clic: en la cabecera del menú, también con el menú recogido. La luz se abre desde el botón. */
import { IconButton } from "./Button";
import { toggleTheme, useNight } from "./look";

export function ThemeButton() {
  const night = useNight();
  return <IconButton icon={night ? "sun" : "moon"} className="theme-btn" label={night ? "Pasar a claro" : "Pasar a oscuro"} onClick={(e) => toggleTheme(e.currentTarget)} />;
}
