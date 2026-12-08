param([string]$Pids)
# Suma memoria de cada árbol de procesos (raíz + descendientes). Salida: JSON.
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, PrivatePageCount
$out = @()
foreach ($p in ($Pids -split ',')) {
  $root = [int]$p
  $ids = New-Object System.Collections.Generic.List[int]
  $ids.Add($root)
  $i = 0
  while ($i -lt $ids.Count) {
    $cur = $ids[$i]
    foreach ($c in ($all | Where-Object { $_.ParentProcessId -eq $cur })) { $ids.Add([int]$c.ProcessId) }
    $i++
  }
  $procs = $all | Where-Object { $ids -contains [int]$_.ProcessId }
  $out += [pscustomobject]@{
    root = $root
    names = (($procs | ForEach-Object { '{0}={1}' -f $_.Name, [math]::Round($_.WorkingSetSize/1MB) }) -join ',')
    wsMB = [math]::Round((($procs | Measure-Object WorkingSetSize -Sum).Sum) / 1MB)
    privMB = [math]::Round((($procs | Measure-Object PrivatePageCount -Sum).Sum) / 1MB)
  }
}
$out | ConvertTo-Json -Compress
