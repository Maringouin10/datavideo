# PTZ Director - installation / mise a jour sur Windows 10/11.
#
# Dans PowerShell (pas besoin d'etre administrateur) :
#   powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/Maringouin10/datavideo/main/install/install-windows.ps1 | iex"
#
# Ce que fait le script (relancable sans risque : il sert aussi a mettre a jour) :
#   1. installe Node.js dans %LOCALAPPDATA%\PTZ Director\node si Node 20+ n'est pas deja la ;
#   2. telecharge le code depuis GitHub (pas besoin de git) dans %LOCALAPPDATA%\PTZ Director\app,
#      en gardant votre config.json (cameras, scenes) s'il existe deja ;
#   3. npm install (Electron, ffmpeg pour la video RTSP, detecteur de personnes) ;
#   4. cree des raccourcis sur le Bureau et dans le menu Demarrer, et lance l'application.
#
# Variables optionnelles : $env:PTZ_BRANCH (defaut main), $env:PTZ_HOME, $env:PTZ_NO_LAUNCH = '1'.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest est 10x plus lent avec la barre de progression
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Repo    = 'Maringouin10/datavideo'
$Branch  = if ($env:PTZ_BRANCH) { $env:PTZ_BRANCH } else { 'main' }
$PtzHome = if ($env:PTZ_HOME) { $env:PTZ_HOME } else { Join-Path $env:LOCALAPPDATA 'PTZ Director' }
$AppDir  = Join-Path $PtzHome 'app'
$NodeDir = Join-Path $PtzHome 'node'
$NodeMajorMin = 20

function Say($m)  { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Warn($m) { Write-Host "[!] $m" -ForegroundColor Yellow }
function Die($m)  { Write-Host "[x] $m" -ForegroundColor Red; Read-Host 'Appuyez sur Entree pour fermer'; exit 1 }

try {
  if (-not [Environment]::Is64BitOperatingSystem) { Die 'Windows 64 bits est necessaire.' }
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
  New-Item -ItemType Directory -Force -Path $PtzHome | Out-Null

  # ------------------------------------------------------------ 1. Node.js
  Say 'Node.js'
  function NodeOk {
    $n = Get-Command node -ErrorAction SilentlyContinue
    if (-not $n) { return $false }
    try { return ([int](& node -p "process.versions.node.split('.')[0]")) -ge $NodeMajorMin } catch { return $false }
  }
  $env:Path = "$NodeDir;$env:Path"
  if (NodeOk) {
    Write-Host "Node $(node -v) trouve : $((Get-Command node).Source)"
  } else {
    Write-Host "Installation de Node.js (LTS) dans $NodeDir (aucun droit administrateur necessaire)..."
    $ver = 'v22.12.0'
    try {
      $index = Invoke-RestMethod 'https://nodejs.org/dist/index.json'
      $lts = $index | Where-Object { $_.lts } | Select-Object -First 1
      if ($lts) { $ver = $lts.version }
    } catch { Warn "Liste des versions Node indisponible, on prend $ver" }
    $tmpZip = Join-Path $env:TEMP "node-$ver.zip"
    Invoke-WebRequest "https://nodejs.org/dist/$ver/node-$ver-win-$arch.zip" -OutFile $tmpZip -UseBasicParsing
    $tmpX = Join-Path $env:TEMP "node-$ver-x"
    if (Test-Path $tmpX) { Remove-Item -Recurse -Force $tmpX }
    Expand-Archive $tmpZip -DestinationPath $tmpX -Force
    if (Test-Path $NodeDir) { Remove-Item -Recurse -Force $NodeDir }
    Move-Item (Get-ChildItem $tmpX | Select-Object -First 1).FullName $NodeDir
    Remove-Item -Force $tmpZip; Remove-Item -Recurse -Force $tmpX
    if (-not (NodeOk)) { Die 'Node.js n''a pas pu etre installe.' }
    Write-Host "Node $(node -v) installe."
  }

  # ------------------------------------------------------------ 2. code de l'application
  Say "Telechargement de PTZ Director ($Repo, branche $Branch)"
  $tmp = Join-Path $env:TEMP ("ptz-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
  New-Item -ItemType Directory -Force -Path $tmp | Out-Null
  $zip = Join-Path $tmp 'src.zip'
  Invoke-WebRequest "https://codeload.github.com/$Repo/zip/refs/heads/$Branch" -OutFile $zip -UseBasicParsing
  Expand-Archive $zip -DestinationPath (Join-Path $tmp 'x') -Force
  $src = (Get-ChildItem (Join-Path $tmp 'x') -Directory | Select-Object -First 1).FullName
  if (-not (Test-Path (Join-Path $src 'package.json'))) { Die 'L''archive telechargee ne contient pas l''application.' }

  if (Test-Path $AppDir) {
    # l'application ne doit pas tourner pendant la mise a jour
    Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($AppDir, 'OrdinalIgnoreCase') } |
      ForEach-Object { Write-Host 'Fermeture de PTZ Director...'; Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Milliseconds 800
    # garder config.json (cameras, scenes) et node_modules (evite de tout retelecharger)
    $cfg = Join-Path $AppDir 'config.json'
    if (Test-Path $cfg) { Copy-Item $cfg (Join-Path $tmp 'config.keep.json') }
    if (Test-Path (Join-Path $AppDir 'node_modules')) { Move-Item (Join-Path $AppDir 'node_modules') (Join-Path $src 'node_modules') }
    if (Test-Path (Join-Path $AppDir 'build\ai')) {
      New-Item -ItemType Directory -Force -Path (Join-Path $src 'build') | Out-Null
      Move-Item (Join-Path $AppDir 'build\ai') (Join-Path $src 'build\ai')
    }
    Remove-Item -Recurse -Force $AppDir
  }
  Move-Item $src $AppDir
  if (Test-Path (Join-Path $tmp 'config.keep.json')) {
    Copy-Item (Join-Path $tmp 'config.keep.json') (Join-Path $AppDir 'config.json') -Force
    Write-Host 'Votre config.json a ete conserve.'
  }
  Remove-Item -Recurse -Force $tmp
  $version = (Get-Content (Join-Path $AppDir 'package.json') -Raw | ConvertFrom-Json).version
  Write-Host "Version : $version"

  # ------------------------------------------------------------ 3. dependances
  Say 'Installation des dependances (1 a 3 minutes la premiere fois)'
  Push-Location $AppDir
  try {
    & npm.cmd install --no-audit --no-fund --loglevel=error
    if ($LASTEXITCODE -ne 0) { Die 'npm install a echoue. Verifiez la connexion Internet puis relancez le script.' }
  } finally { Pop-Location }

  $electron = Join-Path $AppDir 'node_modules\electron\dist\electron.exe'
  if (-not (Test-Path $electron)) {
    # plan B (proxy, reseau filtre...) : telecharger Electron nous-memes, comme le ferait son installeur
    $ev = (Get-Content (Join-Path $AppDir 'node_modules\electron\package.json') -Raw | ConvertFrom-Json).version
    Warn "Electron ne s'est pas installe tout seul ; telechargement direct de la version $ev..."
    $ez = Join-Path $env:TEMP "electron-$ev.zip"
    try {
      Invoke-WebRequest "https://github.com/electron/electron/releases/download/v$ev/electron-v$ev-win32-$arch.zip" -OutFile $ez -UseBasicParsing
      $dist = Join-Path $AppDir 'node_modules\electron\dist'
      if (Test-Path $dist) { Remove-Item -Recurse -Force $dist }
      Expand-Archive $ez -DestinationPath $dist -Force
      Set-Content -Path (Join-Path $AppDir 'node_modules\electron\path.txt') -Value 'electron.exe' -NoNewline -Encoding ASCII
      Remove-Item -Force $ez
    } catch { Warn "Echec : $($_.Exception.Message)" }
  }
  if (-not (Test-Path $electron)) { Die 'Electron n''a pas ete installe (verifiez la connexion Internet puis relancez le script).' }
  if (Test-Path (Join-Path $AppDir 'node_modules\ffmpeg-static\ffmpeg.exe')) { Write-Host 'ffmpeg : OK (video RTSP disponible)' }
  else { Warn 'ffmpeg introuvable : la video en direct sera desactivee.' }

  # ------------------------------------------------------------ 4. raccourcis
  Say 'Raccourcis'
  $icon = Join-Path $AppDir 'build\icon.ico'
  $shell = New-Object -ComObject WScript.Shell
  function MakeShortcut($path, $arguments) {
    $s = $shell.CreateShortcut($path)
    $s.TargetPath = $electron
    $s.Arguments = $arguments
    $s.WorkingDirectory = $AppDir
    if (Test-Path $icon) { $s.IconLocation = $icon } else { $s.IconLocation = "$electron,0" }
    $s.Description = 'Controle des cameras PTZ Datavideo'
    $s.Save()
  }
  $startMenu = Join-Path ([Environment]::GetFolderPath('Programs')) 'PTZ Director'
  New-Item -ItemType Directory -Force -Path $startMenu | Out-Null
  $desktop = [Environment]::GetFolderPath('Desktop')
  MakeShortcut (Join-Path $desktop 'PTZ Director.lnk') "`"$AppDir`""
  MakeShortcut (Join-Path $startMenu 'PTZ Director.lnk') "`"$AppDir`""
  MakeShortcut (Join-Path $startMenu 'PTZ Director (simulation).lnk') "`"$AppDir`" --simulate"

  # mise a jour en un double-clic
  $upd = Join-Path $PtzHome 'Mettre a jour PTZ Director.cmd'
  Set-Content -Path $upd -Encoding ASCII -Value @(
    '@echo off',
    "powershell -NoProfile -ExecutionPolicy Bypass -c `"`$env:PTZ_BRANCH='$Branch'; irm https://raw.githubusercontent.com/$Repo/$Branch/install/install-windows.ps1 | iex`""
  )
  $u = $shell.CreateShortcut((Join-Path $startMenu 'Mettre a jour PTZ Director.lnk'))
  $u.TargetPath = $upd; $u.WorkingDirectory = $PtzHome; $u.Save()

  Say 'Termine !'
  Write-Host "  PTZ Director est installe dans : $AppDir"
  Write-Host '  Lancer         : icone "PTZ Director" sur le Bureau ou dans le menu Demarrer'
  Write-Host '  Mode test      : menu Demarrer > PTZ Director > PTZ Director (simulation)'
  Write-Host '  Mettre a jour  : bouton "Update" dans l''application, ou menu Demarrer > Mettre a jour PTZ Director'
  Write-Host "  Configuration  : $AppDir\config.json"
  Write-Host '  Au premier lancement, Windows peut demander d''autoriser le pare-feu : acceptez (reseau prive)'
  Write-Host '  pour que les cameras et le Stream Deck puissent communiquer avec l''application.'

  if ($env:PTZ_NO_LAUNCH -ne '1') {
    Write-Host "`nDemarrage de PTZ Director..."
    Start-Process -FilePath $electron -ArgumentList "`"$AppDir`"" -WorkingDirectory $AppDir
  }
} catch {
  Die "Erreur : $($_.Exception.Message)"
}
