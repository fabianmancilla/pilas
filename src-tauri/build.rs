// tauri_build no vuelve a correr si solo cambian los íconos: se lo pide aquí, para que el .exe
// (y el ícono de la ventana y la bandeja) tome el icon.ico nuevo.
fn main() {
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
