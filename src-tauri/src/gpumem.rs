//! Cuánta memoria de la GPU usan unos procesos (los modelos que carga el router de llama.cpp) y cuánta
//! tiene la tarjeta. Los mismos contadores que muestra el Administrador de tareas («Memoria de GPU
//! dedicada / compartida»), leídos con PDH; en la Radeon 8060S la dedicada es la parte de la RAM que
//! Windows le reservó a la GPU.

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

#[cfg(not(windows))]
pub fn children(_pid: u32) -> Vec<u32> {
    vec![]
}

/// Memoria de GPU (dedicada, compartida) en MB que suman esos procesos; `None` si no se pudo leer.
#[cfg(windows)]
pub fn usage_mb(pids: &[u32]) -> Option<(u64, u64)> {
    if pids.is_empty() {
        return Some((0, 0));
    }
    Some((counter_sum(r"\GPU Process Memory(*)\Dedicated Usage", pids)? >> 20, counter_sum(r"\GPU Process Memory(*)\Shared Usage", pids)? >> 20))
}

#[cfg(not(windows))]
pub fn usage_mb(_pids: &[u32]) -> Option<(u64, u64)> {
    None
}

#[cfg(windows)]
fn counter_sum(path: &str, pids: &[u32]) -> Option<u64> {
    use windows::{
        core::PCWSTR,
        Win32::System::Performance::{
            PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_LARGE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA,
        },
    };
    let wide: Vec<u16> = path.encode_utf16().chain([0]).collect();
    let prefixes: Vec<String> = pids.iter().map(|p| format!("pid_{p}_")).collect();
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
                if item.FmtValue.CStatus == 0 && prefixes.iter().any(|p| name.starts_with(p)) {
                    total += item.FmtValue.Anonymous.largeValue.max(0) as u64;
                }
            }
            Some(total)
        })();
        let _ = PdhCloseQuery(q);
        result
    }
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

#[cfg(not(windows))]
pub fn dedicated_total_mb() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Lee los contadores de este mismo proceso (no usa la GPU: 0) y el total de la tarjeta.
    #[test]
    #[cfg(windows)]
    fn contadores_de_gpu() {
        let me = std::process::id();
        assert!(usage_mb(&[me]).is_some(), "PDH no respondió");
        let total = dedicated_total_mb();
        assert!(total.is_some_and(|t| t >= 512), "{total:?}");
        assert!(children(u32::MAX).is_empty());
    }
}
