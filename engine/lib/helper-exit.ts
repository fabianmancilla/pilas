/**
 * Cierre de los ayudantes (`engine/helpers/`): sale cuando ya se entregó todo lo que se escribió.
 *
 * En macOS y Windows, escribir a una tubería es asíncrono: con `process.exit()` a secas, lo que pase de su tamaño
 * (64 KB en macOS) se pierde y la ventana recibe la respuesta cortada.
 */
export function leave(code: number): void {
  process.stdout.write("", () => process.exit(code));
}
