# =====================================================================
#  RELANCE DU BACKEND PORTAIL SONABHY (PM2)                 2026-12-22
# =====================================================================
#  Usage (PowerShell en administrateur, sur le serveur) :
#    .\scripts\relancer-portail.ps1                  -> etat, et relance seulement si le portail ne repond pas
#    .\scripts\relancer-portail.ps1 -Forcer          -> relance dans tous les cas
#    .\scripts\relancer-portail.ps1 -Diagnostic      -> etat seulement, ne relance rien
#    .\scripts\relancer-portail.ps1 -InstallerTache  -> lance ce script a chaque demarrage du serveur
#
#  Ce que fait le script :
#   1. retrouve PM2 et son dossier de travail (PM2_HOME, comme deploy-xampp-universel.ps1) ;
#   2. demarre MySQL et Apache s'ils sont arretes, puis ATTEND que MySQL accepte les connexions
#      (au demarrage de la VM, le backend lance trop tot plantait en boucle) ;
#   3. verifie que le portail REPOND sur son port (la colonne "pid" de pm2 list n'est pas fiable sous
#      Windows : elle affiche N/A quand PM2 ne peut pas lire les statistiques du processus, par exemple
#      sans l'outil wmic, alors que l'application tourne) ;
#   4. relance si besoin (pm2 startOrRestart ecosystem.deploy.config.js), verifie de nouveau, puis pm2 save ;
#   5. ecrit tout dans logs\relance-portail.log.
#  Aucun fichier de l'application, aucune donnee de la base n'est modifie.
# =====================================================================
param(
    [string]$Nom = "portail_sonabhy",
    [string]$Backend = (Split-Path $PSScriptRoot -Parent),
    [string]$Pm2 = "",
    [string]$Pm2Home = "",
    [int]$AttenteMySqlSecondes = 300,
    [switch]$Forcer,
    [switch]$Diagnostic,
    [switch]$InstallerTache
)

$ErrorActionPreference = "Continue"
$journalDir = Join-Path $Backend "logs"
if (-not (Test-Path $journalDir)) { New-Item -ItemType Directory -Path $journalDir -Force | Out-Null }
$journal = Join-Path $journalDir "relance-portail.log"

function Ecrire($niveau, $texte) {
    $ligne = "{0} [{1}] {2}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $niveau, $texte
    Add-Content -Path $journal -Value $ligne -Encoding UTF8
    $couleur = switch ($niveau) { "OK" { "Green" } "ERREUR" { "Red" } "ATTENTION" { "Yellow" } default { "Gray" } }
    Write-Host $ligne -ForegroundColor $couleur
}

$estAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Ecrire "INFO" "---- Relance du portail ($Nom) - compte $env:USERNAME$(if ($estAdmin) { ' (administrateur)' }) ----"

# ---------------------------------------------------------------- PM2
if (-not $Pm2Home) {
    $Pm2Home = if ($env:PM2_HOME) { $env:PM2_HOME }
               elseif ([Environment]::GetEnvironmentVariable("PM2_HOME", "Machine")) { [Environment]::GetEnvironmentVariable("PM2_HOME", "Machine") }
               else { Join-Path $env:USERPROFILE ".pm2" }
}
$env:PM2_HOME = $Pm2Home

if (-not $Pm2) {
    $cmd = Get-Command pm2.cmd -ErrorAction SilentlyContinue
    if ($cmd) { $Pm2 = $cmd.Source }
    else {
        foreach ($c in @("$env:APPDATA\npm\pm2.cmd", "C:\ProgramData\npm\pm2.cmd", "$env:ProgramFiles\nodejs\pm2.cmd")) {
            if (Test-Path $c) { $Pm2 = $c; break }
        }
    }
}
if (-not $Pm2 -or -not (Test-Path $Pm2)) { Ecrire "ERREUR" "pm2.cmd introuvable (indiquez-le avec -Pm2 'C:\...\pm2.cmd')."; exit 1 }
Ecrire "INFO" "PM2 : $Pm2 - PM2_HOME : $Pm2Home"

# ---------------------------------------------------------------- .env (port du backend, base de donnees)
$envVars = @{}
$envFile = Join-Path $Backend ".env"
if (Test-Path $envFile) {
    foreach ($l in Get-Content $envFile) {
        if ($l -match '^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$') { $envVars[$Matches[1]] = $Matches[2].Trim('"', "'") }
    }
} else { Ecrire "ATTENTION" "Fichier .env introuvable dans $Backend" }
$port   = if ($envVars["PORT"]) { [int]$envVars["PORT"] } else { 5000 }
$ecoFile = Join-Path $Backend "ecosystem.deploy.config.js"
if (Test-Path $ecoFile) {
    $m = Select-String -Path $ecoFile -Pattern 'PORT:\s*(\d+)' | Select-Object -First 1
    if ($m) { $port = [int]$m.Matches[0].Groups[1].Value }
}
$dbHost = if ($envVars["DB_HOST"]) { $envVars["DB_HOST"] } else { "127.0.0.1" }
if ($dbHost -eq "localhost") { $dbHost = "127.0.0.1" }
$dbPort = if ($envVars["DB_PORT"]) { [int]$envVars["DB_PORT"] } else { 3306 }

function Test-Port($h, $p) {
    $client = New-Object System.Net.Sockets.TcpClient
    try { $iar = $client.BeginConnect($h, $p, $null, $null); $ok = $iar.AsyncWaitHandle.WaitOne(2000) -and $client.Connected; return $ok }
    catch { return $false } finally { $client.Close() }
}

# Le portail repond-il ? Toute reponse HTTP (meme 401 / 404) prouve que le serveur ecoute.
function Test-Portail {
    try { Invoke-WebRequest "http://127.0.0.1:$port/api/health" -UseBasicParsing -TimeoutSec 5 | Out-Null; return $true }
    catch { return [bool]$_.Exception.Response }
}

# ---------------------------------------------------------------- MySQL et Apache
function Assurer-Service($libelle, $motif) {
    $svc = Get-CimInstance Win32_Service -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match $motif -or ($_.PathName -and $_.PathName -match $motif) } | Select-Object -First 1
    if (-not $svc) { Ecrire "INFO" "$libelle : aucun service Windows trouve (lance depuis le panneau XAMPP ?)"; return }
    if ($svc.State -eq "Running") { Ecrire "OK" "$libelle : service '$($svc.Name)' demarre"; return }
    if ($Diagnostic) { Ecrire "ATTENTION" "$libelle : service '$($svc.Name)' ARRETE ($($svc.State))"; return }
    try { Start-Service -Name $svc.Name -ErrorAction Stop; Ecrire "OK" "$libelle : service '$($svc.Name)' demarre par le script" }
    catch { Ecrire "ERREUR" "$libelle : demarrage du service '$($svc.Name)' impossible ($($_.Exception.Message))" }
}
Assurer-Service "MySQL"  'mysqld\.exe|^mysql'
Assurer-Service "Apache" 'httpd\.exe|^Apache'

$debut = Get-Date
while (-not (Test-Port $dbHost $dbPort)) {
    if ($Diagnostic -or ((Get-Date) - $debut).TotalSeconds -ge $AttenteMySqlSecondes) { break }
    Start-Sleep -Seconds 5
}
if (Test-Port $dbHost $dbPort) { Ecrire "OK" "MySQL accepte les connexions ($dbHost`:$dbPort)" }
else { Ecrire "ERREUR" "MySQL ne repond pas sur $dbHost`:$dbPort$(if (-not $Diagnostic) { " apres $AttenteMySqlSecondes s" }) : le backend ne pourra pas fonctionner." }

# ---------------------------------------------------------------- Etat dans PM2
function Lire-App {
    $json = ((& $Pm2 jlist 2>$null | Out-String) -split "`r?`n" | Where-Object { $_.TrimStart().StartsWith("[") } | Select-Object -Last 1)
    if (-not $json) { return $null }
    try { return (ConvertFrom-Json $json) | Where-Object { $_.name -eq $Nom } | Select-Object -First 1 } catch { return $null }
}
function Decrire-App($app) {
    if (-not $app) { return "absente de PM2" }
    $pidTxt = if ($app.pid) { $app.pid } else { "N/A" }
    return "statut $($app.pm2_env.status), pid $pidTxt, redemarrages $($app.pm2_env.restart_time)"
}

$app = Lire-App
Ecrire "INFO" "PM2 : '$Nom' $(Decrire-App $app)"
# Qui ecoute vraiment sur le port ? (fiable meme quand pm2 list affiche N/A)
$ecoute = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
if ($ecoute) {
    $proc = Get-Process -Id $ecoute.OwningProcess -ErrorAction SilentlyContinue
    Ecrire "INFO" "Port $port : ecoute par le processus $($ecoute.OwningProcess) ($($proc.ProcessName))"
} else { Ecrire "ATTENTION" "Port $port : personne n'ecoute" }
if (-not (Get-Command wmic -ErrorAction SilentlyContinue)) {
    Ecrire "INFO" "wmic absent de Windows : 'pm2 list' affiche pid N/A et 0b de memoire meme quand l'application tourne (sans gravite)."
}

$repond = Test-Portail
if ($repond) { Ecrire "OK" "Le portail repond sur http://127.0.0.1:$port" } else { Ecrire "ATTENTION" "Le portail ne repond pas sur le port $port" }

if ($Diagnostic) { Ecrire "INFO" "Mode diagnostic : rien n'a ete relance."; exit $(if ($repond) { 0 } else { 1 }) }

# ---------------------------------------------------------------- Relance
if ($repond -and -not $Forcer) {
    Ecrire "OK" "Rien a relancer (utilisez -Forcer pour relancer quand meme)."
} else {
    Push-Location $Backend
    if (Test-Path $ecoFile) {
        Ecrire "INFO" "Relance : pm2 startOrRestart ecosystem.deploy.config.js --only $Nom"
        & $Pm2 startOrRestart $ecoFile --only $Nom --env production --update-env 2>&1 | Out-Null
    } elseif ($app) {
        Ecrire "INFO" "Relance : pm2 restart $Nom"
        & $Pm2 restart $Nom --update-env 2>&1 | Out-Null
    } else {
        Ecrire "INFO" "Demarrage : pm2 start server.js --name $Nom"
        & $Pm2 start (Join-Path $Backend "server.js") --name $Nom --cwd $Backend 2>&1 | Out-Null
    }
    Pop-Location

    $repond = $false
    for ($i = 0; $i -lt 30 -and -not $repond; $i++) { Start-Sleep -Seconds 2; $repond = Test-Portail }
    $app = Lire-App
    if ($repond) {
        Ecrire "OK" "Portail relance et en ligne ($(Decrire-App $app))"
        & $Pm2 save 2>&1 | Out-Null
        Ecrire "OK" "Liste PM2 enregistree (pm2 save)"
    } else {
        Ecrire "ERREUR" "Le portail ne repond toujours pas ($(Decrire-App $app)). Dernieres erreurs :"
        (& $Pm2 logs $Nom --err --lines 30 --nostream 2>&1 | Out-String) -split "`r?`n" | Where-Object { $_ } |
            Select-Object -Last 30 | ForEach-Object { Ecrire "ERREUR" "  $_" }
    }
}

# ---------------------------------------------------------------- Tache planifiee au demarrage
if ($InstallerTache) {
    if (-not $estAdmin) { Ecrire "ERREUR" "-InstallerTache demande une console PowerShell en administrateur."; exit 1 }
    $nomTache = "PORTAIL SONABHY - relance au demarrage"
    $script   = $MyInvocation.MyCommand.Path
    $arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -Nom `"$Nom`" -Backend `"$Backend`" -Pm2 `"$Pm2`" -Pm2Home `"$Pm2Home`""
    $action    = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arguments -WorkingDirectory $Backend
    $trigger   = New-ScheduledTaskTrigger -AtStartup
    $trigger.Delay = "PT1M"
    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType S4U -RunLevel Highest
    $settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
    if (Get-ScheduledTask -TaskName $nomTache -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $nomTache -Confirm:$false }
    Register-ScheduledTask -TaskName $nomTache -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
        -Description "Attend MySQL puis verifie / relance le portail SONABHY dans PM2 (scripts\relancer-portail.ps1)" | Out-Null
    Ecrire "OK" "Tache planifiee '$nomTache' installee (1 min apres le demarrage du serveur)"
    # L'ancienne tache (simple 'pm2 resurrect' 30 s apres le demarrage) ferait doublon : elle est desactivee, pas supprimee
    $ancienne = Get-ScheduledTask -TaskName "PM2 - relance au demarrage" -ErrorAction SilentlyContinue
    if ($ancienne -and $ancienne.State -ne "Disabled") {
        Disable-ScheduledTask -TaskName "PM2 - relance au demarrage" | Out-Null
        Ecrire "OK" "Ancienne tache 'PM2 - relance au demarrage' desactivee (reactivable dans le Planificateur de taches)"
    }
}

Ecrire "INFO" "Journal : $journal"
exit $(if ($repond) { 0 } else { 1 })
