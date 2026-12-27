<#
    durcir-apache.ps1 — Durcissement Apache du portail PARES (2026-12-06)

    Corrige les deux points relevés par le scan Nikto, sans toucher au code de l'application :
      1. Renvoie un vrai 404 pour une adresse inexistante qui finit par une extension
         (.sql .zip .war .php .env …) au lieu de servir index.html avec un code 200.
      2. Supprime l'en-tête ETag (fuite d'inode, CVE-2003-1418).
    Les routes Angular (/dashboard/candidat …) continuent de recevoir index.html (200).

    MÉTHODE : écrit un fichier .htaccess dans le dossier web (DocumentRoot du portail),
    active mod_rewrite et mod_headers, met AllowOverride à All pour ce dossier, teste la
    configuration (httpd -t) et redémarre Apache. En cas d'échec du test : tout est restauré.

    PRÉCAUTIONS :
      - À lancer EN ADMINISTRATEUR, sur le serveur.
      - Tester d'abord sur la copie si possible. Une sauvegarde horodatée est faite de toute façon.
      - Après coup, vérifier que l'application marche (connexion, F5 sur /dashboard/candidat).

    EXEMPLES :
      .\durcir-apache.ps1                       # auto-détection (XAMPP), demande confirmation
      .\durcir-apache.ps1 -WebRoot "C:\xampp\htdocs\portail" -ApacheRoot "C:\xampp\apache"
      .\durcir-apache.ps1 -DryRun               # montre ce qui serait fait, n'écrit rien
      .\durcir-apache.ps1 -NoRestart            # applique mais ne redémarre pas Apache
#>

#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [string]$ApacheRoot,          # dossier Apache (contient bin\httpd.exe et conf\httpd.conf)
    [string]$WebRoot,             # dossier qui contient index.html (DocumentRoot du portail)
    [switch]$NoRestart,           # ne pas redémarrer Apache à la fin
    [switch]$DryRun               # simulation : n'écrit rien, ne redémarre pas
)

$ErrorActionPreference = 'Stop'
function Info($m)  { Write-Host "[INFO ] $m" -ForegroundColor Cyan }
function Ok($m)    { Write-Host "[  OK ] $m" -ForegroundColor Green }
function Warn($m)  { Write-Host "[WARN ] $m" -ForegroundColor Yellow }
function Fail($m)  { Write-Host "[ERREUR] $m" -ForegroundColor Red }

# Écrit un fichier texte en ASCII SANS BOM (un BOM en tête de .htaccess ou httpd.conf casse Apache)
function Write-TexteAscii($chemin, $contenu) {
    [System.IO.File]::WriteAllText($chemin, $contenu, (New-Object System.Text.ASCIIEncoding))
}

# ── 1. Localiser Apache ────────────────────────────────────────────────────────
if (-not $ApacheRoot) {
    foreach ($c in @('C:\xampp\apache', 'C:\Apache24', 'C:\Program Files\Apache24')) {
        if (Test-Path (Join-Path $c 'bin\httpd.exe')) { $ApacheRoot = $c; break }
    }
}
if (-not $ApacheRoot -or -not (Test-Path (Join-Path $ApacheRoot 'bin\httpd.exe'))) {
    Fail "Apache introuvable. Relancez avec -ApacheRoot ""C:\chemin\vers\apache"" (dossier contenant bin\httpd.exe)."
    exit 1
}
$httpd    = Join-Path $ApacheRoot 'bin\httpd.exe'
$httpdConf = Join-Path $ApacheRoot 'conf\httpd.conf'
if (-not (Test-Path $httpdConf)) { Fail "httpd.conf introuvable : $httpdConf"; exit 1 }
Info "Apache     : $ApacheRoot"

# ── 2. Localiser le dossier web (DocumentRoot du portail) ──────────────────────
if (-not $WebRoot) {
    # Cherche la ligne DocumentRoot dans httpd.conf et les vhosts
    $confs = @($httpdConf)
    $vhosts = Join-Path $ApacheRoot 'conf\extra\httpd-vhosts.conf'
    if (Test-Path $vhosts) { $confs += $vhosts }
    foreach ($f in $confs) {
        foreach ($ligne in Get-Content $f) {
            if ($ligne -match '^\s*DocumentRoot\s+"?([^"]+?)"?\s*$') {
                $cand = $Matches[1]
                if ((Test-Path (Join-Path $cand 'index.html')) -and $cand -notmatch 'htdocs$') { $WebRoot = $cand; break }
                if (-not $WebRoot -and (Test-Path (Join-Path $cand 'index.html'))) { $WebRoot = $cand }
            }
        }
    }
}
if (-not $WebRoot -or -not (Test-Path (Join-Path $WebRoot 'index.html'))) {
    Fail "Dossier web introuvable (doit contenir index.html). Relancez avec -WebRoot ""C:\chemin\vers\portail""."
    exit 1
}
$WebRoot = (Resolve-Path $WebRoot).Path
$htaccess = Join-Path $WebRoot '.htaccess'
Info "Dossier web: $WebRoot"

Write-Host ""
Warn "Le script va modifier : $htaccess  et  $httpdConf (modules + AllowOverride)."
if (-not $DryRun) {
    $rep = Read-Host "Continuer ? (o/N)"
    if ($rep -notmatch '^[oO]') { Info "Annulé par l'utilisateur."; exit 0 }
}

# ── 3. Sauvegarde horodatée ────────────────────────────────────────────────────
$horodatage = Get-Date -Format 'yyyyMMdd_HHmmss'
$sauvegarde = Join-Path $env:TEMP "apache_sauvegarde_$horodatage"
if (-not $DryRun) {
    New-Item -ItemType Directory -Path $sauvegarde -Force | Out-Null
    Copy-Item $httpdConf (Join-Path $sauvegarde 'httpd.conf') -Force
    if (Test-Path $htaccess) { Copy-Item $htaccess (Join-Path $sauvegarde 'htaccess.ancien') -Force }
    Ok "Sauvegarde : $sauvegarde"
} else {
    Info "[DryRun] Sauvegarde qui serait créée : $sauvegarde"
}

# ── 4. Contenu du .htaccess ────────────────────────────────────────────────────
$contenuHtaccess = @"
# Durcissement PARES (durcir-apache.ps1, $horodatage) — ne pas modifier à la main.
# 1. Supprimer l'ETag (evite la fuite d'inode)
<IfModule mod_headers.c>
    Header unset ETag
</IfModule>
FileETag None

<IfModule mod_rewrite.c>
    RewriteEngine On

    # 2. Fichier ou dossier reellement present -> servi tel quel
    RewriteCond %{REQUEST_FILENAME} -f [OR]
    RewriteCond %{REQUEST_FILENAME} -d
    RewriteRule ^ - [L]

    # 3. Adresse finissant par une extension (.sql .zip .war .php .env ...) mais inexistante -> vrai 404
    RewriteCond %{REQUEST_URI} \.[a-zA-Z0-9]+$
    RewriteRule ^ - [R=404,L]

    # 4. Tout le reste = routes Angular -> index.html (200)
    RewriteRule ^ /index.html [L]
</IfModule>
"@

# ── 5. Activer mod_rewrite et mod_headers dans httpd.conf ──────────────────────
$confTexte = [System.IO.File]::ReadAllText($httpdConf)
$confModifiee = $confTexte
foreach ($mod in @('rewrite_module', 'headers_module')) {
    # Dé-commente la ligne LoadModule si elle est commentée
    $confModifiee = [System.Text.RegularExpressions.Regex]::Replace(
        $confModifiee,
        "(?m)^\s*#\s*(LoadModule\s+$mod\s)", '$1')
}

# ── 6. AllowOverride All pour le dossier web ───────────────────────────────────
# Cherche un bloc <Directory "WebRoot"> et y met AllowOverride All ; sinon on avertit.
$webEchap = [System.Text.RegularExpressions.Regex]::Escape($WebRoot)
$webSlash = [System.Text.RegularExpressions.Regex]::Escape(($WebRoot -replace '\\', '/'))
$blocDir = "(?is)(<Directory\s+""?(?:$webEchap|$webSlash)[\\/]?""?\s*>)(.*?)(</Directory>)"
$allowOverrideOk = $false
if ($confModifiee -match $blocDir) {
    $confModifiee = [System.Text.RegularExpressions.Regex]::Replace($confModifiee, $blocDir, {
        param($m)
        $corps = $m.Groups[2].Value
        if ($corps -match '(?im)^\s*AllowOverride\s') {
            $corps = [System.Text.RegularExpressions.Regex]::Replace($corps, '(?im)^(\s*)AllowOverride\s+.*$', '$1AllowOverride All')
        } else {
            $corps = "`n    AllowOverride All" + $corps
        }
        $m.Groups[1].Value + $corps + $m.Groups[3].Value
    })
    $allowOverrideOk = $true
} else {
    Warn "Aucun bloc <Directory ""$WebRoot""> trouve dans httpd.conf."
    Warn "Le .htaccess ne sera pris en compte que si AllowOverride est deja a All/FileInfo pour ce dossier."
    Warn "A verifier manuellement si le 404 ne fonctionne pas apres coup."
}

if ($DryRun) {
    Info "[DryRun] .htaccess qui serait ecrit dans : $htaccess"
    Write-Host $contenuHtaccess -ForegroundColor DarkGray
    Info "[DryRun] mod_rewrite / mod_headers seraient actives, AllowOverride All = $allowOverrideOk"
    Info "[DryRun] Aucun fichier n'a ete modifie."
    exit 0
}

# ── 7. Écriture ────────────────────────────────────────────────────────────────
Write-TexteAscii $htaccess $contenuHtaccess
Ok ".htaccess ecrit : $htaccess"
if ($confModifiee -ne $confTexte) {
    Write-TexteAscii $httpdConf $confModifiee
    Ok "httpd.conf mis a jour (modules + AllowOverride)."
} else {
    Info "httpd.conf deja a jour, aucune modification."
}

# ── 8. Test de la configuration (httpd -t) ─────────────────────────────────────
Info "Test de la configuration Apache..."
$test = & $httpd -t 2>&1
$testOk = ($LASTEXITCODE -eq 0) -or ($test -match 'Syntax OK')
if (-not $testOk) {
    Fail "Le test de configuration a echoue :"
    $test | ForEach-Object { Write-Host "    $_" -ForegroundColor Red }
    Warn "Restauration de httpd.conf depuis la sauvegarde..."
    Copy-Item (Join-Path $sauvegarde 'httpd.conf') $httpdConf -Force
    if (Test-Path (Join-Path $sauvegarde 'htaccess.ancien')) {
        Copy-Item (Join-Path $sauvegarde 'htaccess.ancien') $htaccess -Force
    } else {
        Remove-Item $htaccess -Force -ErrorAction SilentlyContinue
    }
    Fail "Rien n'a ete applique. Configuration restauree. Sauvegarde : $sauvegarde"
    exit 1
}
Ok "Configuration valide (Syntax OK)."

# ── 9. Redémarrage d'Apache ────────────────────────────────────────────────────
if ($NoRestart) {
    Warn "Apache N'A PAS ete redemarre (-NoRestart). Les changements prendront effet au prochain redemarrage."
} else {
    Info "Redemarrage d'Apache..."
    $service = Get-Service -ErrorAction SilentlyContinue |
               Where-Object { $_.Name -match 'apache' -or $_.DisplayName -match 'Apache' } |
               Select-Object -First 1
    try {
        if ($service) {
            Restart-Service $service.Name -Force
            Ok "Service '$($service.Name)' redemarre."
        } else {
            & $httpd -k restart
            Ok "Apache redemarre (httpd -k restart)."
        }
    } catch {
        Warn "Redemarrage automatique impossible : $($_.Exception.Message)"
        Warn "Redemarrez Apache manuellement (panneau XAMPP ou 'httpd -k restart')."
    }
}

# ── 10. Vérification (best-effort) ─────────────────────────────────────────────
Write-Host ""
Info "Verification rapide (si Apache tourne)..."
try {
    $r = Invoke-WebRequest -Uri 'https://127.0.0.1/dump.sql' -Headers @{ Host = 'portail.sonabhy.bf' } `
         -SkipCertificateCheck -SkipHttpErrorCheck -TimeoutSec 10 -ErrorAction Stop
    if ($r.StatusCode -eq 404) { Ok "Verification : /dump.sql renvoie bien 404." }
    else { Warn "Verification : /dump.sql renvoie $($r.StatusCode) (attendu 404). Verifiez AllowOverride." }
} catch {
    Info "Verification automatique indisponible sur ce PowerShell. A verifier a la main :"
    Info "    curl -I https://portail.sonabhy.bf/dump.sql   -> doit afficher 404 et plus d'ETag"
}

Write-Host ""
Ok "Termine."
Info "Sauvegarde conservee : $sauvegarde"
Info "A verifier : connexion au portail, puis F5 sur une page profonde (/dashboard/candidat)."
Info "Pour revenir en arriere : restaurez httpd.conf depuis la sauvegarde et supprimez $htaccess, puis redemarrez Apache."
