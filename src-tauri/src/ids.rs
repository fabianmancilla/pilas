//! IDs cortos, ordenables por fecha de creación y válidos como `--session-id` de Pi
//! (letras, números, `.`, `_`, `-`): `<prefijo>-<ms en base36><azar en base36>`.

use std::{
    collections::hash_map::RandomState,
    hash::{BuildHasher, Hasher},
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

const DIGITS: &[u8; 36] = b"0123456789abcdefghijklmnopqrstuvwxyz";

fn base36(mut n: u64, width: usize) -> String {
    let mut out = vec![b'0'; width];
    for slot in out.iter_mut().rev() {
        *slot = DIGITS[(n % 36) as usize];
        n /= 36;
    }
    String::from_utf8(out).expect("ASCII")
}

/// `p-…` proyecto, `t-…` tarea, `r-…` ejecución, `i-…` aviso.
pub fn new_id(prefix: &str) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    // RandomState trae llaves aleatorias por proceso: basta para que dos IDs no choquen.
    let mut h = RandomState::new().build_hasher();
    h.write_u64(ms);
    h.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    h.write_u32(std::process::id());
    // 9 dígitos base36 de milisegundos alcanzan hasta el año 5188; 8 de azar ≈ 41 bits.
    format!("{prefix}-{}{}", base36(ms, 9), base36(h.finish() % 36u64.pow(8), 8))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn unicos_ordenables_y_validos_para_pi() {
        let ids: Vec<String> = (0..2000).map(|_| new_id("r")).collect();
        let set: HashSet<_> = ids.iter().collect();
        assert_eq!(set.len(), ids.len(), "hubo IDs repetidos");
        for id in &ids {
            assert_eq!(id.len(), 2 + 17);
            assert!(id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'), "{id}");
        }
        // Creados en milisegundos distintos → orden alfabético = orden de creación.
        let a = new_id("t");
        std::thread::sleep(std::time::Duration::from_millis(3));
        let b = new_id("t");
        assert!(a[..11] < b[..11], "{a} !< {b}");
    }

    #[test]
    fn base36_de_ancho_fijo() {
        assert_eq!(base36(0, 4), "0000");
        assert_eq!(base36(35, 2), "0z");
        assert_eq!(base36(36, 2), "10");
    }
}
