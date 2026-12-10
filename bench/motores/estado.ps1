$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
"RAM visible GB: {0:N1}" -f ($cs.TotalPhysicalMemory/1GB)
"RAM libre GB: {0:N1}" -f ($os.FreePhysicalMemory/1MB)
"Commit limite GB: {0:N1}" -f ($os.TotalVirtualMemorySize/1MB)
"Commit libre GB: {0:N1}" -f ($os.FreeVirtualMemory/1MB)
Get-CimInstance Win32_PageFileUsage | ForEach-Object { "Pagefile {0}: {1} MB asignados, {2} MB en uso" -f $_.Name, $_.AllocatedBaseSize, $_.CurrentUsage }
Get-CimInstance Win32_VideoController | ForEach-Object { "GPU: {0} driver {1} ({2})" -f $_.Name, $_.DriverVersion, $_.DriverDate }
$names = 'LM Studio','lms','llama-server','ollama','ollama app','flm','lemond','strata','gufo','koboldcpp','llama-bench'
Get-Process | Where-Object { $names -contains $_.ProcessName -or $_.ProcessName -like 'llama*' } | ForEach-Object { "PROC {0} pid {1} {2:N0} MB" -f $_.ProcessName, $_.Id, ($_.WorkingSet64/1MB) }
# GPU: memoria dedicada y compartida en uso (contadores de rendimiento)
try {
  $d = (Get-Counter '\GPU Adapter Memory(*)\Dedicated Usage' -ErrorAction Stop).CounterSamples | Measure-Object CookedValue -Sum
  $s = (Get-Counter '\GPU Adapter Memory(*)\Shared Usage' -ErrorAction Stop).CounterSamples | Measure-Object CookedValue -Sum
  "GPU dedicada en uso GB: {0:N1} · compartida en uso GB: {1:N1}" -f ($d.Sum/1GB), ($s.Sum/1GB)
} catch { "contadores GPU: $_" }
# TDR / reinicios del driver en las últimas 48 h
Get-WinEvent -FilterHashtable @{LogName='System'; StartTime=(Get-Date).AddHours(-48)} -ErrorAction SilentlyContinue | Where-Object { $_.Id -in 4101,141,117 -or $_.ProviderName -like '*amdkmdag*' -or $_.ProviderName -like '*Display*' } | Select-Object -First 10 | ForEach-Object { "EVENTO {0} {1} {2}: {3}" -f $_.TimeCreated, $_.ProviderName, $_.Id, ($_.Message -split "`n")[0] }
