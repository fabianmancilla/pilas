# Bandeja de una Pilas de prueba sin el ratón (F3): abre el menú de su ícono como un clic derecho (el
# mensaje que el shell le manda a tray-icon), lo lee con Win32 y elige una opción con el teclado
# (↓ hasta resaltarla, comprobando que quedó resaltada, y Enter), como una persona.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ui/bandeja.ps1 -ProcId <pid>                      lee el menú (y lo cierra con Esc)
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ui/bandeja.ps1 -ProcId <pid> -Elegir "Pausar rutinas"
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ui/bandeja.ps1 -ProcId <pid> -Clic       clic izquierdo en el ícono (abre Pilas)
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ui/bandeja.ps1 -ProcId <pid> -Ocultar    como la X: la ventana a la bandeja
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/ui/bandeja.ps1 -ProcId <pid> -Visible    ¿la ventana se ve?
#
# Solo para instancias de prueba (scripts/ui/lanzar-prueba.mjs). El menú aparece un momento donde esté
# el puntero. UI Automation no sirve aquí: muda dibuja el menú y UIA solo ve un panel vacío.
param([int]$ProcId, [string]$Elegir = "", [switch]$Ocultar, [switch]$Visible, [switch]$Clic)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class PilasTray {
  public delegate bool EnumProc(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr m);
  [DllImport("user32.dll")] public static extern uint GetMenuState(IntPtr m, uint pos, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetMenuString(IntPtr m, uint pos, StringBuilder s, int n, uint flags);
  // Primera ventana de nivel superior del proceso con esa clase (visible si se pide) o cuyo título
  // empieza con `title`. PowerShell pasa $null como "": vacío = no buscar por eso.
  public static IntPtr Find(uint pid, string cls, string title, bool visible) {
    IntPtr found = IntPtr.Zero;
    EnumWindows(delegate (IntPtr h, IntPtr p) {
      uint wpid; GetWindowThreadProcessId(h, out wpid);
      if (wpid != pid || (visible && !IsWindowVisible(h))) return true;
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      var t = new StringBuilder(256); GetWindowText(h, t, 256);
      if ((!string.IsNullOrEmpty(cls) && c.ToString() == cls) || (!string.IsNullOrEmpty(title) && t.ToString().StartsWith(title))) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$WM_KEYDOWN = 0x0100; $MF_BYPOSITION = 0x400; $MF_SEPARATOR = 0x800; $MF_HILITE = 0x80
function Key($h, $vk) { [void][PilasTray]::PostMessage($h, $WM_KEYDOWN, [IntPtr]$vk, [IntPtr]::Zero); Start-Sleep -Milliseconds 120 }

$main = [PilasTray]::Find([uint32]$ProcId, "", "Pilas", $false)
if ($Visible) { "visible=" + ($main -ne [IntPtr]::Zero -and [PilasTray]::IsWindowVisible($main)); exit 0 }
if ($Ocultar) {
  if ($main -eq [IntPtr]::Zero) { "sin ventana principal"; exit 1 }
  [void][PilasTray]::PostMessage($main, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)   # WM_CLOSE = la X
  "oculté la ventana"; exit 0
}

$tray = [PilasTray]::Find([uint32]$ProcId, "tray_icon_app", "", $false)
if ($tray -eq [IntPtr]::Zero) { "sin ventana de la bandeja (¿el pid es de Pilas?)"; exit 1 }
# WM_USER_TRAYICON (6002 en tray-icon 0.27) con el botón que se soltó: lo que manda el shell.
if ($Clic) { [void][PilasTray]::PostMessage($tray, 6002, [IntPtr]::Zero, [IntPtr]0x202); "clic en el ícono"; exit 0 }
[void][PilasTray]::PostMessage($tray, 6002, [IntPtr]::Zero, [IntPtr]0x205)   # WM_RBUTTONUP

$menu = [IntPtr]::Zero
for ($i = 0; $i -lt 40 -and $menu -eq [IntPtr]::Zero; $i++) {
  Start-Sleep -Milliseconds 100
  $menu = [PilasTray]::Find([uint32]$ProcId, "#32768", "", $true)
}
if ($menu -eq [IntPtr]::Zero) { "el menú no se abrió"; exit 1 }
$hmenu = [PilasTray]::SendMessage($menu, 0x01E1, [IntPtr]::Zero, [IntPtr]::Zero)   # MN_GETHMENU
$items = @()
for ($i = 0; $i -lt [PilasTray]::GetMenuItemCount($hmenu); $i++) {
  if ([PilasTray]::GetMenuState($hmenu, [uint32]$i, $MF_BYPOSITION) -band $MF_SEPARATOR) { continue }
  $sb = New-Object System.Text.StringBuilder 256
  [void][PilasTray]::GetMenuString($hmenu, [uint32]$i, $sb, 256, $MF_BYPOSITION)
  $items += [pscustomobject]@{ Pos = $i; Name = $sb.ToString() }
}
"menú: " + (($items | ForEach-Object { $_.Name }) -join " | ")

if ($Elegir) {
  $rank = [array]::IndexOf(@($items | ForEach-Object { $_.Name }), $Elegir)
  if ($rank -lt 0) { Key $menu 0x1B; "no está la opción «$Elegir»"; exit 1 }
  for ($k = 0; $k -le $rank; $k++) { Key $menu 0x28 }   # ↓ (la primera resalta la primera opción)
  $pos = $items[$rank].Pos
  if (-not ([PilasTray]::GetMenuState($hmenu, [uint32]$pos, $MF_BYPOSITION) -band $MF_HILITE)) {
    Key $menu 0x1B; "no quedó resaltada «$Elegir»"; exit 1
  }
  Key $menu 0x0D   # Enter
  "elegí: $Elegir"
} else {
  Key $menu 0x1B   # Esc
}
for ($i = 0; $i -lt 30; $i++) {
  if ([PilasTray]::Find([uint32]$ProcId, "#32768", "", $true) -eq [IntPtr]::Zero) { "menú cerrado"; exit 0 }
  Start-Sleep -Milliseconds 100
}
"el menú sigue abierto"; exit 1
