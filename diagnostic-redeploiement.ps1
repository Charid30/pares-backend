<#
.SYNOPSIS
  Diagnostic EN LECTURE SEULE du redéploiement automatique : ne modifie rien, ne déploie rien.

  À lancer sur le serveur, en administrateur, dans le dossier de deploy-xampp-universel.ps1 :
    .\diagnostic-redeploiement.ps1
  Pour chaque application planifiée : tâche, dernière exécution, fin du dernier journal, et état Git
  du frontend et du backend (les mêmes contrôles que le mode -Auto, sans git pull ni fusion).
#>
$ErrorActionPreference = 'Continue'
$env:GIT_TERMINAL_PROMPT = '0'; $env:GCM_INTERACTIVE = 'never'
$DossierJournaux = Join-Path $PSScriptRoot 'journaux_deploiement'

function Titre([string]$t) { Write-Host ''; Write-Host "=== $t ===" -ForegroundColor Cyan }
function Info([string]$t) { Write-Host "  $t" }
function Alerte([string]$t) { Write-Host "  [!] $t" -ForegroundColor Yellow }

$estAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $estAdmin) { Alerte 'Pas en administrateur : certaines tâches peuvent être invisibles.' }

# 1. Toutes les tâches qui lancent le déploiement (quel que soit leur nom)
Titre 'Tâches planifiées de déploiement'
$taches = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { [string]@($_.Actions)[0].Arguments -match 'deploy-xampp-universel' })
if (-not $taches.Count) { Alerte 'Aucune tâche ne lance deploy-xampp-universel.ps1.' }
foreach ($t in $taches) {
  $i = Get-ScheduledTaskInfo -TaskName $t.TaskName -TaskPath $t.TaskPath
  $a = @($t.Actions)[0]
  Write-Host ''
  Info "Tâche        : $($t.TaskPath)$($t.TaskName)  (état : $($t.State), compte : $($t.Principal.UserId), connexion : $($t.Principal.LogonType))"
  Info "Arguments    : $($a.Arguments)"
  Info "Heures       : $(@($t.Triggers | ForEach-Object { ([datetime]$_.StartBoundary).ToString('HH:mm') + $(if (-not $_.Enabled) { ' (désactivé)' }) }) -join ', ')"
  $derniere = if ($i.LastRunTime.Year -gt 2000) { '{0:dd/MM/yyyy HH:mm}' -f $i.LastRunTime } else { 'jamais' }
  Info "Dernière     : $derniere   code $($i.LastTaskResult) (0 = OK, 267011 = jamais lancée, 267009 = en cours, 1 = arrêt du script)"
  Info ("Prochaine    : {0:dd/MM/yyyy HH:mm}" -f $i.NextRunTime)
  Info "Manquées     : $($i.NumberOfMissedRuns)   (exécutions prévues non lancées)"
  $s = $t.Settings
  Info "Conditions   : réseau requis = $($s.RunOnlyIfNetworkAvailable), rattrapage = $($s.StartWhenAvailable), réveil = $($s.WakeToRun), inactivité requise = $($s.RunOnlyIfIdle)"
  if ($a.Arguments -match '-Frontend\s+"([^"]+)"' -and -not (Test-Path $Matches[1])) { Alerte "Le dossier $($Matches[1]) n'existe pas." }
  if ($a.Arguments -match '-File\s+"([^"]+)"' -and -not (Test-Path $Matches[1])) { Alerte "Le script $($Matches[1]) n'existe pas." }
}

# 1 bis. Pourquoi une heure prévue a-t-elle été sautée ? Serveur éteint / en veille, ou refus du Planificateur
$depuis = (Get-Date).AddDays(-4)
Titre 'Démarrages, arrêts et veille du serveur (4 derniers jours)'
try {
  $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
  Info ("Dernier démarrage : {0:dd/MM/yyyy HH:mm}" -f $boot)
} catch {}
# 6005 démarrage, 6006 arrêt propre, 6008 arrêt brutal, 1074 arrêt / redémarrage demandé, 42 veille, 1 sortie de veille
$sys = @(Get-WinEvent -FilterHashtable @{ LogName = 'System'; StartTime = $depuis; Id = 6005, 6006, 6008, 1074, 42, 1 } -ErrorAction SilentlyContinue |
  Where-Object { $_.Id -ne 1 -or $_.ProviderName -eq 'Microsoft-Windows-Power-Troubleshooter' })
if (-not $sys.Count) { Info 'Aucun démarrage, arrêt ni passage en veille : le serveur est resté allumé.' }
$libelles = @{ 6005 = 'Démarrage'; 6006 = 'Arrêt propre'; 6008 = 'ARRÊT BRUTAL (coupure ?)'; 1074 = 'Arrêt / redémarrage demandé'; 42 = 'Mise en VEILLE'; 1 = 'Sortie de veille' }
$sys | Sort-Object TimeCreated | ForEach-Object { Info ('{0:dd/MM HH:mm}  {1}' -f $_.TimeCreated, $libelles[$_.Id]) }

Titre 'Journal du Planificateur pour ces tâches (4 derniers jours)'
$journalTs = Get-WinEvent -ListLog 'Microsoft-Windows-TaskScheduler/Operational' -ErrorAction SilentlyContinue
if (-not $journalTs -or -not $journalTs.IsEnabled) {
  Alerte "L'historique du Planificateur est désactivé : impossible de savoir pourquoi une tâche n'a pas démarré."
  Info "  Pour l'activer (sans effet sur les tâches) : Planificateur de tâches > Action > Activer l'historique de toutes les tâches."
} else {
  # 100 lancée, 102 terminée, 101 / 104 échec de lancement ou d'ouverture de session (mot de passe ?),
  # 103 échec de l'action, 153 / 332 conditions non remplies (réseau...), 322 / 328 déjà en cours ou refusée
  $noms = @($taches | ForEach-Object { "$($_.TaskPath)$($_.TaskName)" })
  $ev = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-TaskScheduler/Operational'; StartTime = $depuis } -ErrorAction SilentlyContinue |
    Where-Object { $m = $_.Message; $noms | Where-Object { $m -like "*$_*" } })
  if (-not $ev.Count) { Alerte 'Aucun événement : le Planificateur n''a même pas tenté de lancer ces tâches (serveur éteint ou en veille aux heures prévues ?).' }
  $ev | Sort-Object TimeCreated | Where-Object { $_.Id -notin 107, 108, 110, 129, 200, 201 } | ForEach-Object {
    $ligne = ($_.Message -split "`r?`n")[0]
    $alerte = $_.Id -in 101, 103, 104, 153, 311, 322, 328, 332
    $texte = '{0:dd/MM HH:mm}  [{1}] {2}' -f $_.TimeCreated, $_.Id, $ligne
    if ($alerte) { Alerte $texte } else { Info $texte }
  }
}

# 2. État Git d'un dépôt : mêmes blocages que le mode -Auto
function Etat-Git([string]$libelle, [string]$dossier, [string]$remote, [string]$branche) {
  if (-not $dossier -or -not (Test-Path $dossier)) { Alerte "$libelle : dossier introuvable ($dossier)"; return }
  $racine = (& git -C $dossier rev-parse --show-toplevel 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { Alerte "$libelle : pas un dépôt Git lisible : $racine"; return }
  $courante = (& git -C $dossier rev-parse --abbrev-ref HEAD 2>&1 | Out-String).Trim()
  $commit = (& git -C $dossier log -1 --format='%h %cd %s' --date=format:'%d/%m/%Y %H:%M' 2>&1 | Out-String).Trim()
  Info "$libelle : $racine  (branche $courante)"
  Info "  Version en place : $commit"
  if ($courante -eq 'HEAD') { Alerte "$libelle : HEAD détaché, le mode -Auto s'arrête." }
  $fetch = (& git -C $dossier fetch --dry-run $remote $branche 2>&1 | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) { Alerte "$libelle : git fetch impossible (identifiants, dépôt privé ou réseau) : $fetch" }
  else {
    # fetch --dry-run ne met rien à jour : on compare avec la dernière copie connue de la branche distante
    $distant = (& git -C $dossier ls-remote $remote "refs/heads/$branche" 2>&1 | Out-String).Trim()
    if ($distant) { Info "  GitHub $remote/$branche : $($distant.Substring(0, 7))" }
  }
  $avance = (& git -C $dossier rev-list --count "$remote/$branche..HEAD" 2>&1 | Out-String).Trim()
  if ($avance -match '^\d+$' -and [int]$avance -gt 0) {
    Alerte "$libelle : $avance commit(s) faits SUR LE SERVEUR, absents de GitHub : le mode -Auto s'arrête."
    & git -C $dossier log --oneline "$remote/$branche..HEAD" 2>&1 | Select-Object -First 10 | ForEach-Object { Info "    $_" }
  }
  $modifies = @(& git -C $dossier status --porcelain --untracked-files=no 2>&1 | Where-Object { $_ -and $_ -notmatch 'package-lock\.json' })
  if ($modifies.Count) {
    Alerte "$libelle : fichiers modifiés sur le serveur : le mode -Auto s'arrête."
    $modifies | Select-Object -First 15 | ForEach-Object { Info "    $_" }
  }
}

# 3. Par application : deploy.json, dernier journal, Git
foreach ($t in $taches) {
  $arguments = [string]@($t.Actions)[0].Arguments
  if ($arguments -notmatch '-Frontend\s+"([^"]+)"') { continue }
  $front = $Matches[1]
  $cfgPath = Join-Path $front 'deploy.json'
  Titre "Application : $front"
  if (-not ($arguments -match '-Auto')) { Alerte 'La tâche ne lance pas le mode -Auto.' }
  if (-not (Test-Path $cfgPath)) { Alerte "Pas de deploy.json dans $front : le mode -Auto s'arrête."; continue }
  $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  Info "Nom : $($cfg.appName)   Git activé : $([bool]$cfg.git.enabled)   Branche : $($cfg.git.remote)/$($cfg.git.branch)"
  if (-not $cfg.git.enabled) { Alerte "Git n'est pas activé dans deploy.json : le dernier push n'est jamais récupéré." }
  if ($cfg.backend) { Info "Backend : $($cfg.backend.path)  (PM2 '$($cfg.backend.pm2Name)', migrations : $($cfg.backend.migrateCmd))" }

  $motif = "Application : $([regex]::Escape($cfg.appName))\s*$"
  $journal = Get-ChildItem $DossierJournaux -Filter 'deploiement_*.log' -ErrorAction SilentlyContinue | Sort-Object Name -Descending |
    Where-Object { Select-String -Path $_.FullName -Pattern $motif -Quiet } | Select-Object -First 1
  if ($journal) {
    Info "Dernier journal : $($journal.FullName)"
    Select-String -Path $journal.FullName -Pattern 'ERREUR|\[X\]|impossible|echoue|Aucune nouvelle version|REUSSI|TERMINE|commit\(s\) local|modifications locales' |
      Select-Object -Last 8 | ForEach-Object { Info "    $($_.Line.Trim())" }
  } else { Alerte "Aucun journal pour « $($cfg.appName) » dans $DossierJournaux : la tâche ne démarre peut-être jamais." }

  Etat-Git 'Frontend' $front $cfg.git.remote $cfg.git.branch
  if ($cfg.backend -and $cfg.backend.path) { Etat-Git 'Backend' $cfg.backend.path $cfg.git.remote $cfg.git.branch }
}

Write-Host ''
Info 'Diagnostic terminé : rien n''a été modifié.'
[void](Read-Host "`nAppuyer sur Entrée pour fermer")
