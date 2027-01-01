//! Cuánta memoria de la GPU usan unos procesos (los modelos que carga el router de llama.cpp) y cuánta
//! tiene la tarjeta. Los mismos contadores que muestra el Administrador de tareas («Memoria de GPU
//! dedicada / compartida»), leídos con PDH; en la Radeon 8060S la dedicada es la parte de la RAM que
//! Windows le reservó a la GPU.
//!
//! En macOS (memoria unificada) las mismas funciones salen de `platform::mem` (platform/macos.rs): el
//! tope de Metal para la GPU y la huella de cada proceso.

#[cfg(not(windows))]
pub use crate::platform::mem::{children, dedicated_total_mb, gpu_usage_mb, main_gpu, usage_mb};

/// Los procesos cuyo padre es `pid` (los modelos que lanzó el router).
#[cfg(windows)]
pub fn children(pid: u32) -> Vec<u32> {
    use windows::Win32::{
        Foundation::CloseHandle,
        System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS},
    };
    let mut out = vec![];
    unsafe {
        let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return out };
        let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        let mut ok = Process32FirstW(snap, &mut e).is_ok();
        while ok {
            if e.th32ParentProcessID == pid {
                out.push(e.th32ProcessID);
            }
            ok = Process32NextW(snap, &mut e).is_ok();
        }
        let _ = CloseHandle(snap);
    }
    out
}

/// Cuánta memoria le queda a Windows por prometer, en MB: la RAM más el archivo de paginación, menos lo que ya
/// pidieron los programas (también lo que va a la GPU). En cero, cualquier programa que pida más falla o se congela,
/// aunque quede RAM libre. `None` fuera de Windows: macOS no tiene ese tope.
pub fn commit_free_mb() -> Option<u64> {
    #[cfg(windows)]
    {
        use windows::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
        let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        // SAFETY: la estructura es propia y lleva su tamaño.
        unsafe { GlobalMemoryStatusEx(&mut m) }.ok()?;
        Some(m.ullAvailPageFile >> 20)
    }
    #[cfg(not(windows))]
    None
}

/// Memoria de GPU (dedicada, compartida) en MB que suman esos procesos; `None` si no se pudo leer.
#[cfg(windows)]
pub fn usage_mb(pids: &[u32]) -> Option<(u64, u64)> {
    if pids.is_empty() {
        return Some((0, 0));
    }
    Some((counter_sum(r"\GPU Process Memory(*)\Dedicated Usage", pids)? >> 20, counter_sum(r"\GPU Process Memory(*)\Shared Usage", pids)? >> 20))
}

#[cfg(windows)]
fn counter_sum(path: &str, pids: &[u32]) -> Option<u64> {
    let prefixes: Vec<String> = pids.iter().map(|p| format!("pid_{p}_")).collect();
    counter_filtered(path, |name| prefixes.iter().any(|p| name.starts_with(p)))
}

#[cfg(windows)]
fn counter_filtered(path: &str, keep: impl Fn(&str) -> bool) -> Option<u64> {
    use windows::{
        core::PCWSTR,
        Win32::System::Performance::{
            PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_LARGE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
        },
    };
    let wide: Vec<u16> = path.encode_utf16().chain([0]).collect();
    unsafe {
        let mut q = PDH_HQUERY::default();
        if PdhOpenQueryW(PCWSTR::null(), 0, &mut q) != 0 {
            return None;
        }
        let result = (|| {
            let mut c = PDH_HCOUNTER::default();
            if PdhAddEnglishCounterW(q, PCWSTR(wide.as_ptr()), 0, &mut c) != 0 || PdhCollectQueryData(q) != 0 {
                return None;
            }
            let (mut size, mut count) = (0u32, 0u32);
            if PdhGetFormattedCounterArrayW(c, PDH_FMT_LARGE, &mut size, &mut count, None) != PDH_MORE_DATA {
                return None;
            }
            // El búfer lleva los elementos y, detrás, los nombres: se pide en bytes.
            let n = (size as usize).div_ceil(std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>()) + 1;
            let mut buf = vec![PDH_FMT_COUNTERVALUE_ITEM_W::default(); n];
            if PdhGetFormattedCounterArrayW(c, PDH_FMT_LARGE, &mut size, &mut count, Some(buf.as_mut_ptr())) != 0 {
                return None;
            }
            let mut total = 0u64;
            for item in &buf[..count as usize] {
                let name = item.szName.to_string().unwrap_or_default().to_ascii_lowercase();
                if item.FmtValue.CStatus == 0 && keep(&name) {
                    total += item.FmtValue.Anonymous.largeValue.max(0) as u64;
                }
            }
            Some(total)
        })();
        let _ = PdhCloseQuery(q);
        result
    }
}

/// La GPU donde corren los modelos: el adaptador con más memoria dedicada (DXGI). En esta PC hay
/// otro adaptador que también aparece en los contadores, así que no se puede sumar todo.
#[derive(Debug, Clone)]
pub struct Gpu {
    /// Prefijo de sus instancias en los contadores: `luid_0x00000000_0x00010bbb` (en Mac, «metal»: no se usa).
    #[cfg_attr(not(windows), allow(dead_code))]
    pub luid: String,
    pub dedicated_mb: u64,
    /// Memoria del sistema que Windows le deja usar (en memoria unificada, el resto del modelo va aquí).
    /// En Mac es 0: todo lo que la GPU puede usar va en `dedicated_mb`.
    pub shared_mb: u64,
}

#[cfg(windows)]
pub fn main_gpu() -> Option<Gpu> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE};
    static GPU: std::sync::OnceLock<Option<Gpu>> = std::sync::OnceLock::new();
    GPU.get_or_init(|| {
        let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.ok()?;
        let mut best: Option<Gpu> = None;
        for i in 0.. {
            let Ok(adapter) = (unsafe { factory.EnumAdapters1(i) }) else { break };
            let Ok(d) = (unsafe { adapter.GetDesc1() }) else { continue };
            if d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0 {
                continue;
            }
            let g = Gpu {
                luid: format!("luid_0x{:08x}_0x{:08x}", d.AdapterLuid.HighPart as u32, d.AdapterLuid.LowPart),
                dedicated_mb: (d.DedicatedVideoMemory as u64) >> 20,
                shared_mb: (d.SharedSystemMemory as u64) >> 20,
            };
            if best.as_ref().is_none_or(|b| g.dedicated_mb > b.dedicated_mb) {
                best = Some(g);
            }
        }
        best.filter(|g| g.dedicated_mb > 0)
    })
    .clone()
}

/// Memoria (dedicada, compartida) en MB que usan TODOS los programas en esa GPU.
#[cfg(windows)]
pub fn gpu_usage_mb(gpu: &Gpu) -> Option<(u64, u64)> {
    let mine = |name: &str| name.starts_with(&gpu.luid);
    Some((
        counter_filtered(r"\GPU Adapter Memory(*)\Dedicated Usage", mine)? >> 20,
        counter_filtered(r"\GPU Adapter Memory(*)\Shared Usage", mine)? >> 20,
    ))
}

/// Memoria dedicada de la GPU más grande del equipo, en MB (lo que Windows anota del adaptador:
/// `HardwareInformation.qwMemorySize` en la clase de adaptadores de pantalla).
#[cfg(windows)]
pub fn dedicated_total_mb() -> Option<u64> {
    use winreg::{enums::HKEY_LOCAL_MACHINE, RegKey};
    let class = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}").ok()?;
    class
        .enum_keys()
        .flatten()
        .filter(|k| k.len() == 4 && k.chars().all(|c| c.is_ascii_digit()))
        .filter_map(|k| class.open_subkey(&k).ok())
        .filter_map(|k| k.get_raw_value("HardwareInformation.qwMemorySize").ok())
        .filter_map(|v| v.bytes.get(..8).map(|b| u64::from_le_bytes(b.try_into().unwrap_or([0; 8]))))
        .max()
        .map(|b| b >> 20)
        .filter(|mb| *mb > 0)
}

#[cfg(test)]
mod tests {
    #[cfg(windows)]
    use super::*;

    /// Lee los contadores de este mismo proceso (no usa la GPU: 0) y el total de la tarjeta.
    #[test]
    #[cfg(windows)]
    fn contadores_de_gpu() {
        // Necesita una GPU de verdad: los runners de la CI son máquinas virtuales sin tarjeta.
        if std::env::var_os("CI").is_some() {
            eprintln!("contadores_de_gpu: omitida en la CI (sin GPU); corre en una PC con tarjeta");
            return;
        }
        let me = std::process::id();
        assert!(usage_mb(&[me]).is_some(), "PDH no respondió");
        let total = dedicated_total_mb();
        assert!(total.is_some_and(|t| t >= 512), "{total:?}");
        assert!(children(u32::MAX).is_empty());
        let gpu = main_gpu().expect("DXGI no dio la GPU");
        assert!(gpu.luid.starts_with("luid_0x") && gpu.shared_mb > 0, "{gpu:?}");
        let (d, s) = gpu_usage_mb(&gpu).expect("contadores del adaptador");
        eprintln!("GPU {gpu:?}: en uso {d} MB dedicada + {s} MB compartida");
        assert!(d > 0 && d <= gpu.dedicated_mb + 512 && s <= gpu.shared_mb, "{d} {s} de {gpu:?}");
    }
}
