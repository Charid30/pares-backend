<#
.SYNOPSIS
  Certificat Let's Encrypt pour portail.sonabhy.bf (Apache de XAMPP + backend Node), avec renouvellement automatique.

.DESCRIPTION
  Mode interactif (par défaut), à lancer en administrateur sur le serveur :
    1. installe le client Let's Encrypt Posh-ACME (module PowerShell) s'il manque ;
    2. lit la configuration d'Apache (XAMPP) pour trouver les fichiers du certificat et le dossier web ;
    3. vérifie que http://<domaine>/.well-known/acme-challenge/ est bien servi par ce serveur ;
    4. fait un essai sur le serveur de test de Let's Encrypt, puis obtient le vrai certificat ;
    5. remplace les fichiers du certificat (l'ancien est sauvegardé à côté : *.avant-AAAAMMJJ-HHMMSS),
       vérifie la configuration d'Apache (httpd -t) et revient en arrière en cas d'erreur ;
    6. redémarre Apache / le backend PM2 seulement si vous le confirmez ;
    7. crée la tâche planifiée « PARES - Renouvellement du certificat » (chaque jour à 03:30, compte SYSTEM).

  Mode -Renouveler (lancé par la tâche planifiée, sans question) : renouvelle le certificat quand
  Let's Encrypt le permet (environ 30 jours avant l'échéance), installe les fichiers et redémarre ce qui
  a été choisi lors de l'installation. Journal : C:\ProgramData\PARES-Certificat\renouvellement.log

  Prérequis : le port 80 du serveur doit être joignable depuis Internet (validation HTTP-01) et le DNS
  de portail.sonabhy.bf doit pointer vers ce serveur.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\certificat-letsencrypt.ps1

.EXAMPLE
  # Tester le renouvellement tout de suite (même si l'échéance est lointaine)
  powershell -ExecutionPolicy Bypass -File C:\ProgramData\PARES-Certificat\certificat-letsencrypt.ps1 -Renouveler -Forcer
#>
[CmdletBinding()]
param(
  [switch]$Renouveler,
  [switch]$Forcer
)

$ErrorActionPreference = 'Stop'

$DossierPares   = Join-Path $env:ProgramData 'PARES-Certificat'
$FichierConfig  = Join-Path $DossierPares 'config.json'
$FichierJournal = Join-Path $DossierPares 'renouvellement.log'
$ScriptInstalle = Join-Path $DossierPares 'certificat-letsencrypt.ps1'
$NomTache       = 'PARES - Renouvellement du certificat'

# Données de Posh-ACME (comptes, commandes, certificats) dans un dossier commun :
# la tâche planifiée (compte SYSTEM) retrouve ainsi la commande créée en mode interactif.
$env:POSHACME_HOME = Join-Path $DossierPares 'Posh-ACME'

# ─── Affichage et saisie ─────────────────────────────────────────────────────

function Ecrire-Titre([string]$texte) { Write-Host ''; Write-Host "=== $texte ===" -ForegroundColor Cyan }
function Ecrire-Ok([string]$texte) { Write-Host "  [OK] $texte" -ForegroundColor Green }
function Ecrire-Info([string]$texte) { Write-Host "  $texte" }
function Ecrire-Attention([string]$texte) { Write-Host "  [!] $texte" -ForegroundColor Yellow }
function Ecrire-Erreur([string]$texte) { Write-Host "  [X] $texte" -ForegroundColor Red }

function Lire-Valeur([string]$question, [string]$defaut = '') {
  $invite = if ($defaut) { "$question [$defaut]" } else { $question }
  $reponse = Read-Host $invite
  if ([string]::IsNullOrWhiteSpace($reponse)) { return $defaut }
  return $reponse.Trim()
}

function Confirmer([string]$question, [bool]$defautOui = $true) {
  $suffixe = if ($defautOui) { '(O/n)' } else { '(o/N)' }
  while ($true) {
    $reponse = (Read-Host "$question $suffixe").Trim().ToLower()
    if ($reponse -eq '') { return $defautOui }
    if ($reponse -in 'o', 'oui', 'y', 'yes') { return $true }
    if ($reponse -in 'n', 'non', 'no') { return $false }
  }
}

function Test-AdressePrivee([string]$ip) {
  return $ip -match '^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)'
}

function Test-Administrateur {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ─── Posh-ACME ───────────────────────────────────────────────────────────────

function Initialiser-PoshAcme {
  if (-not (Test-Path $env:POSHACME_HOME)) { New-Item -ItemType Directory -Path $env:POSHACME_HOME -Force | Out-Null }
  if (-not (Get-Module -ListAvailable -Name Posh-ACME)) {
    if ($Renouveler) { throw "Module Posh-ACME absent : relancer le script en mode interactif." }
    Ecrire-Attention "Le module Posh-ACME (client Let's Encrypt pour PowerShell) n'est pas installé."
    if (-not (Confirmer "L'installer maintenant depuis la PowerShell Gallery (pour tous les utilisateurs) ?")) {
      throw "Installation de Posh-ACME refusée."
    }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    if (-not (Get-PackageProvider -ListAvailable -Name NuGet -ErrorAction SilentlyContinue)) {
      Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Force -Scope AllUsers | Out-Null
    }
    Install-Module -Name Posh-ACME -Scope AllUsers -Force -AllowClobber
  }
  Import-Module Posh-ACME -Force
  Ecrire-Ok ("Posh-ACME " + (Get-Module Posh-ACME).Version)
}

function Obtenir-Certificat([string]$domaine, [string]$email, [string]$racineWeb, [string]$serveur) {
  Set-PAServer $serveur
  $parametres = @{
    Domain     = $domaine
    Contact    = $email
    AcceptTOS  = $true
    Plugin     = 'WebRoot'
    PluginArgs = @{ WRPath = $racineWeb }
    Force      = $true
  }
  $libelle = if ($serveur -eq 'LE_STAGE') { 'serveur de test' } else { 'serveur officiel' }
  Ecrire-Info "Demande au $libelle de Let's Encrypt : validation en cours (1 à 2 minutes, sans affichage)..."
  Ecrire-Info "Ne pas cliquer dans la fenêtre : un clic (sélection) met le script en pause ; Échap pour reprendre."
  try {
    $resultat = New-PACertificate @parametres
  } catch {
    $message = $_.Exception.Message
    if ($message -match 'Timeout|timed out|Connection refused|firewall') {
      $message += "`n      => Le port 80 de ce serveur n'est pas joignable depuis Internet. Demander au service informatique" +
                  "`n         d'ouvrir et de rediriger le port 80 (TCP) de l'adresse publique vers ce serveur, comme le port 443," +
                  "`n         puis relancer le script. Test : ouvrir http://$domaine/ depuis un téléphone en 4G (hors Wi-Fi interne)."
    }
    throw $message
  }
  $certificat = @($resultat) | Where-Object { $_ -and $_.KeyFile } | Select-Object -Last 1
  if (-not $certificat) { throw "Let's Encrypt n'a pas renvoyé de certificat ($serveur)." }
  return $certificat
}

# ─── Apache (XAMPP) ──────────────────────────────────────────────────────────

function Resoudre-CheminApache([string]$chemin, [string]$racineApache) {
  $c = $chemin.Trim().Trim('"')
  $c = $c -replace '\$\{SRVROOT\}', $racineApache
  $c = $c -replace '/', '\'
  if ($c -match '^\\[^\\]') { $c = (Split-Path $racineApache -Qualifier) + $c }   # "/xampp/apache/..." -> "C:\xampp\apache\..."
  elseif (-not [IO.Path]::IsPathRooted($c)) { $c = Join-Path $racineApache $c }   # "conf/ssl.crt/..." relatif à ServerRoot
  return [IO.Path]::GetFullPath($c)
}

# Relève dans httpd.conf et conf\extra\*.conf les jeux SSLCertificateFile / KeyFile / ChainFile
# et les DocumentRoot, avec le VirtualHost et le ServerName où ils apparaissent.
function Lire-ConfigApache([string]$racineApache) {
  $fichiers = @(Join-Path $racineApache 'conf\httpd.conf')
  $fichiers += @(Get-ChildItem (Join-Path $racineApache 'conf\extra') -Filter '*.conf' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })

  $jeux = New-Object System.Collections.Generic.List[object]
  $racines = New-Object System.Collections.Generic.List[object]

  foreach ($fichier in $fichiers) {
    if (-not (Test-Path $fichier)) { continue }
    $hoteVirtuel = ''; $serverName = ''; $jeuCourant = $null; $racineCourante = $null
    foreach ($ligne in Get-Content $fichier) {
      $l = $ligne.Trim()
      if ($l -eq '' -or $l.StartsWith('#')) { continue }
      if ($l -match '^<VirtualHost\s+([^>]+)>') { $hoteVirtuel = $Matches[1]; $serverName = ''; $jeuCourant = $null; $racineCourante = $null; continue }
      if ($l -match '^</VirtualHost>') { $hoteVirtuel = ''; $serverName = ''; $jeuCourant = $null; $racineCourante = $null; continue }
      if ($l -match '^ServerName\s+(\S+)') {
        $serverName = $Matches[1]
        if ($jeuCourant) { $jeuCourant.ServerName = $serverName }
        if ($racineCourante) { $racineCourante.ServerName = $serverName }
        continue
      }
      if ($l -match '^DocumentRoot\s+(.+)$') {
        $racineCourante = [pscustomobject]@{ Fichier = $fichier; HoteVirtuel = $hoteVirtuel; ServerName = $serverName; Chemin = (Resoudre-CheminApache $Matches[1] $racineApache) }
        $racines.Add($racineCourante)
        continue
      }
      if ($l -match '^SSLCertificateFile\s+(.+)$') {
        $jeuCourant = [pscustomobject]@{ Fichier = $fichier; HoteVirtuel = $hoteVirtuel; ServerName = $serverName; Cert = (Resoudre-CheminApache $Matches[1] $racineApache); Cle = $null; Chaine = $null }
        $jeux.Add($jeuCourant)
        continue
      }
      if ($jeuCourant -and $l -match '^SSLCertificateKeyFile\s+(.+)$') { $jeuCourant.Cle = Resoudre-CheminApache $Matches[1] $racineApache; continue }
      if ($jeuCourant -and $l -match '^SSLCertificateChainFile\s+(.+)$') { $jeuCourant.Chaine = Resoudre-CheminApache $Matches[1] $racineApache; continue }
    }
  }
  return [pscustomobject]@{ Jeux = $jeux; Racines = $racines }
}

function Tester-ConfigApache([string]$racineApache) {
  $httpd = Join-Path $racineApache 'bin\httpd.exe'
  if (-not (Test-Path $httpd)) { return [pscustomobject]@{ Ok = $true; Sortie = "httpd.exe introuvable : vérification ignorée." } }
  $sortie = cmd /c "`"$httpd`" -t 2>&1"
  return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Sortie = ($sortie -join "`n") }
}

# ─── Vérifications réseau ────────────────────────────────────────────────────

# Dépose un fichier dans .well-known\acme-challenge et le relit par http://<domaine>/ (comme Let's Encrypt).
function Tester-Defi([string]$domaine, [string]$racineWeb) {
  $dossier = Join-Path $racineWeb '.well-known\acme-challenge'
  New-Item -ItemType Directory -Path $dossier -Force | Out-Null
  $nom = 'pares-test-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
  $contenu = 'pares-ok-' + (Get-Date -Format 'yyyyMMddHHmmss')
  $fichier = Join-Path $dossier $nom
  Set-Content -Path $fichier -Value $contenu -NoNewline -Encoding ASCII

  $ancienRappel = [Net.ServicePointManager]::ServerCertificateValidationCallback
  try {
    # Une redirection vers https:// avec le certificat expiré ne doit pas faire échouer le test
    # (Let's Encrypt suit la redirection sans vérifier le certificat).
    $parametres = @{ Uri = "http://$domaine/.well-known/acme-challenge/$nom"; UseBasicParsing = $true; TimeoutSec = 15 }
    if ($PSVersionTable.PSVersion.Major -ge 6) { $parametres['SkipCertificateCheck'] = $true }
    else { [Net.ServicePointManager]::ServerCertificateValidationCallback = { $true } }
    $reponse = Invoke-WebRequest @parametres
    $texte = if ($reponse.Content -is [byte[]]) { [Text.Encoding]::ASCII.GetString($reponse.Content) } else { [string]$reponse.Content }
    if ($texte.Trim() -eq $contenu) { return $true }
    Ecrire-Attention "Le serveur a répondu, mais pas avec le fichier de test (page de l'application à la place ?)."
    return $false
  } catch {
    Ecrire-Attention ("Requête de test : " + $_.Exception.Message)
    return $false
  } finally {
    [Net.ServicePointManager]::ServerCertificateValidationCallback = $ancienRappel
    Remove-Item $fichier -Force -ErrorAction SilentlyContinue
  }
}

# Lit le certificat réellement servi (connexion locale avec le nom du domaine, comme un navigateur).
function Lire-CertificatEnLigne([string]$domaine, [int]$port = 443, [string]$hote = '127.0.0.1') {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $client.Connect($hote, $port)
    $rappel = [Net.Security.RemoteCertificateValidationCallback] { param($s, $c, $ch, $e) $true }
    $flux = New-Object Net.Security.SslStream($client.GetStream(), $false, $rappel)
    $flux.AuthenticateAsClient($domaine)
    $certificat = New-Object Security.Cryptography.X509Certificates.X509Certificate2($flux.RemoteCertificate)
    $flux.Dispose()
    return $certificat
  } catch {
    return $null
  } finally {
    $client.Close()
  }
}

# ─── Installation des fichiers ───────────────────────────────────────────────

function Fichier-Source($certificat, [string]$source) {
  switch ($source) {
    'cle'     { return $certificat.KeyFile }
    'cert'    { return $certificat.CertFile }
    'chaine'  { return $certificat.ChainFile }
    'complet' { return $certificat.FullChainFile }
  }
  throw "Source inconnue : $source"
}

function Installer-Fichiers($certificat, $destinations) {
  $horodatage = Get-Date -Format 'yyyyMMdd-HHmmss'
  $sauvegardes = @()
  foreach ($d in $destinations) {
    $dossier = Split-Path $d.Cible -Parent
    if (-not (Test-Path $dossier)) { New-Item -ItemType Directory -Path $dossier -Force | Out-Null }
    $copie = $null
    if (Test-Path $d.Cible) {
      $copie = "$($d.Cible).avant-$horodatage"
      Copy-Item $d.Cible $copie -Force
    }
    $sauvegardes += [pscustomobject]@{ Cible = $d.Cible; Sauvegarde = $copie }
    Copy-Item (Fichier-Source $certificat $d.Source) $d.Cible -Force
    Ecrire-Ok "$($d.Cible)  <-  $($d.Source)"
  }
  return $sauvegardes
}

function Restaurer-Fichiers($sauvegardes) {
  foreach ($s in $sauvegardes) {
    if ($s.Sauvegarde) { Copy-Item $s.Sauvegarde $s.Cible -Force }
    else { Remove-Item $s.Cible -Force -ErrorAction SilentlyContinue }
  }
  Ecrire-Attention "Anciens fichiers du certificat remis en place."
}

# ─── Redémarrages ────────────────────────────────────────────────────────────

function Redemarrer-ServiceApache([string]$nomService) {
  Restart-Service -Name $nomService -Force
  Ecrire-Ok "Service $nomService redémarré."
}

function Redemarrer-Pm2($pm2) {
  if ($pm2.Home) { $env:PM2_HOME = $pm2.Home }
  $sortie = cmd /c "`"$($pm2.Chemin)`" restart $($pm2.Nom) 2>&1"
  if ($LASTEXITCODE -ne 0) { throw "pm2 restart $($pm2.Nom) a échoué : $($sortie -join ' ')" }
  Ecrire-Ok "Backend PM2 « $($pm2.Nom) » redémarré."
}

function Lire-FichierEnv([string]$chemin) {
  $valeurs = @{}
  if (-not (Test-Path $chemin)) { return $valeurs }
  foreach ($ligne in Get-Content $chemin) {
    if ($ligne -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$') {
      $valeurs[$Matches[1]] = $Matches[2].Trim().Trim('"').Trim("'")
    }
  }
  return $valeurs
}

# ─── Mode renouvellement (tâche planifiée) ───────────────────────────────────

function Lancer-Renouvellement {
  if (-not (Test-Path $DossierPares)) { New-Item -ItemType Directory -Path $DossierPares -Force | Out-Null }
  Start-Transcript -Path $FichierJournal -Append | Out-Null
  try {
    Write-Host "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] Vérification du renouvellement"
    if (-not (Test-Path $FichierConfig)) { throw "Configuration absente ($FichierConfig) : lancer d'abord le script en mode interactif." }
    $config = Get-Content $FichierConfig -Raw | ConvertFrom-Json
    Initialiser-PoshAcme
    Set-PAServer LE_PROD

    $certificat = Submit-Renewal -MainDomain $config.Domaine -Force:$Forcer
    $certificat = @($certificat) | Where-Object { $_ -and $_.KeyFile } | Select-Object -Last 1
    if (-not $certificat) {
      $commande = Get-PAOrder -MainDomain $config.Domaine
      Ecrire-Info "Pas encore à renouveler (renouvellement possible à partir du $($commande.RenewAfter))."
      return
    }
    Ecrire-Ok "Nouveau certificat valable jusqu'au $($certificat.NotAfter)."

    $sauvegardes = Installer-Fichiers $certificat $config.Destinations
    if ($config.RacineApache) {
      $test = Tester-ConfigApache $config.RacineApache
      if (-not $test.Ok) {
        Restaurer-Fichiers $sauvegardes
        throw "Configuration Apache refusée après installation : $($test.Sortie)"
      }
    }
    if ($config.ServiceApache) { Redemarrer-ServiceApache $config.ServiceApache }
    elseif ($config.RacineApache) {
      Ecrire-Attention "Apache n'est pas un service Windows : le nouveau certificat sera pris en compte au prochain redémarrage d'Apache (XAMPP Control Panel)."
    }
    if ($config.Pm2 -and $config.Pm2.Actif) { Redemarrer-Pm2 $config.Pm2 }

    $enLigne = Lire-CertificatEnLigne $config.Domaine 443
    if ($enLigne) { Ecrire-Info "Certificat servi sur le port 443 : valable jusqu'au $($enLigne.NotAfter)." }
  } catch {
    Ecrire-Erreur $_.Exception.Message
    exit 1
  } finally {
    Stop-Transcript | Out-Null
  }
}

# ─── Mode interactif ─────────────────────────────────────────────────────────

function Lancer-Installation {
  Write-Host ''
  Write-Host "Certificat Let's Encrypt - Portail SONABHY" -ForegroundColor Cyan
  Write-Host "Appuyez sur Entrée pour garder la valeur proposée entre crochets."

  if (-not (Test-Administrateur)) { throw "Lancer PowerShell en tant qu'administrateur (clic droit > Exécuter en tant qu'administrateur)." }
  if (-not (Test-Path $DossierPares)) { New-Item -ItemType Directory -Path $DossierPares -Force | Out-Null }

  # 1. Domaine et contact
  Ecrire-Titre "1. Domaine"
  $domaine = Lire-Valeur "Nom de domaine" 'portail.sonabhy.bf'
  do { $email = Lire-Valeur "E-mail de contact (avertissements d'expiration de Let's Encrypt)" } while ($email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$')
  # DNS du réseau local (peut donner l'adresse interne du serveur) et DNS public (celui de Let's Encrypt)
  $adressesLocales = @()
  try {
    $adressesLocales = @(Resolve-DnsName -Name $domaine -Type A -ErrorAction Stop | Where-Object { $_.IPAddress } | ForEach-Object { $_.IPAddress })
  } catch {
    Ecrire-Attention "Impossible de résoudre $domaine sur le réseau local : $($_.Exception.Message)"
  }
  $adressesPubliques = @()
  foreach ($resolveur in '8.8.8.8', '1.1.1.1') {
    try {
      $adressesPubliques = @(Resolve-DnsName -Name $domaine -Type A -Server $resolveur -DnsOnly -QuickTimeout -ErrorAction Stop | Where-Object { $_.IPAddress } | ForEach-Object { $_.IPAddress })
      break
    } catch { }
  }
  if ($adressesPubliques.Count -eq 0) {
    # Réseau qui bloque le DNS sortant (port 53) : DNS public interrogé en HTTPS (Google DNS-over-HTTPS)
    try {
      [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
      $reponseDoh = Invoke-RestMethod -Uri "https://dns.google/resolve?name=$domaine&type=A" -UseBasicParsing -TimeoutSec 10
      $adressesPubliques = @($reponseDoh.Answer | Where-Object { $_.type -eq 1 } | ForEach-Object { $_.data })
    } catch { }
  }
  $viaReseauInterne = @($adressesLocales | Where-Object { Test-AdressePrivee $_ }).Count -gt 0
  if ($adressesLocales.Count -gt 0) {
    $precision = if ($viaReseauInterne) { '  (adresse du réseau interne : normal sur place)' } else { '' }
    Ecrire-Info "DNS du réseau local : $domaine -> $($adressesLocales -join ', ')$precision"
  }
  if ($adressesPubliques.Count -gt 0) { Ecrire-Info "DNS public (Internet) : $domaine -> $($adressesPubliques -join ', ')" }
  else { Ecrire-Attention "DNS public injoignable depuis ce réseau : comparaison faite avec le DNS local." }

  # Adresse publique du serveur (celle que Let's Encrypt joindra sur le port 80) : à comparer au DNS public.
  # @() : une seule adresse resterait sinon une chaîne, et [0] en donnerait le premier caractère.
  $adressesReference = @(if ($adressesPubliques.Count -gt 0) { $adressesPubliques } else { $adressesLocales })
  $proposition = @($adressesReference | Where-Object { -not (Test-AdressePrivee $_) }) | Select-Object -First 1
  $ipValide = '^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$'
  do {
    $ipPublique = Lire-Valeur "Adresse IP publique de ce serveur (celle vue depuis Internet)" ([string]$proposition)
  } while ($ipPublique -notmatch $ipValide -or @($Matches[1..4] | Where-Object { [int]$_ -gt 255 }).Count -gt 0)
  if (Test-AdressePrivee $ipPublique) {
    Ecrire-Attention "$ipPublique est une adresse privée (réseau interne) : Let's Encrypt ne peut pas la joindre."
  }
  if ($adressesReference -contains $ipPublique) {
    Ecrire-Ok "Le DNS public de $domaine pointe bien vers $ipPublique."
  } else {
    Ecrire-Attention "Le DNS de $domaine ($($adressesReference -join ', ')) ne pointe pas vers $ipPublique."
    Ecrire-Attention "Vérifier l'adresse saisie, ou corriger l'enregistrement DNS (type A) avant de continuer."
    if (-not (Confirmer "Continuer quand même ?" $false)) { return }
  }

  # 2. Client Let's Encrypt
  Ecrire-Titre "2. Client Let's Encrypt (Posh-ACME)"
  Initialiser-PoshAcme

  # 3. Apache
  Ecrire-Titre "3. Apache (XAMPP)"
  $destinations = New-Object System.Collections.Generic.List[object]
  $racineApache = Lire-Valeur "Dossier d'Apache" 'C:\xampp\apache'
  $racineWeb = ''
  if (Test-Path (Join-Path $racineApache 'conf\httpd.conf')) {
    $configApache = Lire-ConfigApache $racineApache

    if ($configApache.Jeux.Count -eq 0) {
      Ecrire-Attention "Aucun SSLCertificateFile actif trouvé dans la configuration d'Apache."
    } else {
      Ecrire-Info "Fichiers de certificat déclarés dans Apache :"
      $parDefaut = @()
      for ($i = 0; $i -lt $configApache.Jeux.Count; $i++) {
        $j = $configApache.Jeux[$i]
        Write-Host ("   [{0}] {1}  (VirtualHost {2}, ServerName {3})" -f ($i + 1), (Split-Path $j.Fichier -Leaf), $j.HoteVirtuel, $(if ($j.ServerName) { $j.ServerName } else { '-' }))
        Write-Host "       certificat : $($j.Cert)"
        Write-Host "       clé        : $($j.Cle)"
        if ($j.Chaine) { Write-Host "       chaîne     : $($j.Chaine)" }
        if ($j.ServerName -like "$domaine*") { $parDefaut += ($i + 1) }
      }
      if ($parDefaut.Count -eq 0) { $parDefaut = 1..$configApache.Jeux.Count }
      $choix = Lire-Valeur "Numéros des jeux à remplacer (séparés par des virgules, 0 = aucun)" ($parDefaut -join ',')
      $numeros = @($choix -split '[,; ]+' | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ } |
                   Where-Object { $_ -ge 1 -and $_ -le $configApache.Jeux.Count })
      if ($numeros.Count -eq 0) {
        Ecrire-Attention "Aucun fichier d'Apache ne sera remplacé : le site garderait son certificat expiré."
      }
      $certsChoisis = @($numeros | ForEach-Object { $configApache.Jeux[$_ - 1].Cert })
      foreach ($n in $numeros) {
        $j = $configApache.Jeux[$n - 1]
        # Une chaîne utilisée aussi par un autre site (autre certificat, non choisi) ne doit pas être écrasée.
        $autresSites = @()
        if ($j.Chaine) {
          $autresSites = @($configApache.Jeux | Where-Object { $_.Chaine -eq $j.Chaine -and $certsChoisis -notcontains $_.Cert })
        }
        if ($j.Chaine -and $autresSites.Count -eq 0) {
          $destinations.Add([pscustomobject]@{ Source = 'cert'; Cible = $j.Cert })
          $destinations.Add([pscustomobject]@{ Source = 'chaine'; Cible = $j.Chaine })
        } else {
          # Apache 2.4.8+ accepte la chaîne complète dans SSLCertificateFile.
          $destinations.Add([pscustomobject]@{ Source = 'complet'; Cible = $j.Cert })
          if ($autresSites.Count -gt 0) {
            $noms = ($autresSites | ForEach-Object { $_.ServerName } | Select-Object -Unique) -join ', '
            Ecrire-Attention "[$n] La chaîne $(Split-Path $j.Chaine -Leaf) sert aussi à $noms : elle n'est pas modifiée."
            Ecrire-Attention "    Le certificat complet (avec sa chaîne) est mis dans $(Split-Path $j.Cert -Leaf)."
            Ecrire-Attention "    Conseil : dans $(Split-Path $j.Fichier -Leaf), retirer la ligne SSLCertificateChainFile du VirtualHost de $domaine"
            Ecrire-Attention "    (sinon Apache envoie en plus la chaîne de $noms ; les navigateurs l'ignorent en général)."
          }
        }
        if ($j.Cle) { $destinations.Add([pscustomobject]@{ Source = 'cle'; Cible = $j.Cle }) }
      }
    }

    $racinesHttp = @($configApache.Racines | Where-Object { $_.ServerName -like "$domaine*" -and $_.HoteVirtuel -notmatch ':443' })
    if ($racinesHttp.Count -eq 0) { $racinesHttp = @($configApache.Racines | Where-Object { $_.HoteVirtuel -eq '' }) }
    if ($racinesHttp.Count -gt 0) { $racineWeb = $racinesHttp[0].Chemin }
  } else {
    Ecrire-Attention "httpd.conf introuvable dans $racineApache : Apache ne sera pas configuré."
    $racineApache = ''
  }

  # Service Windows d'Apache (nécessaire pour le redémarrage automatique au renouvellement)
  $serviceApache = ''
  if ($racineApache) {
    $services = @(Get-Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'Apache*' })
    if ($services.Count -gt 0) {
      $serviceApache = Lire-Valeur "Service Windows d'Apache" $services[0].Name
    } else {
      Ecrire-Attention "Apache ne tourne pas comme service Windows."
      Ecrire-Attention "Le renouvellement automatique copiera bien les fichiers, mais Apache ne les prendra qu'à son prochain redémarrage."
      Ecrire-Attention "Conseil : XAMPP Control Panel (en administrateur) > case « Svc » d'Apache, puis relancer ce script."
    }
  }

  # 4. Dossier web servi en HTTP (validation Let's Encrypt)
  Ecrire-Titre "4. Dossier web servi sur http://$domaine/"
  do {
    $racineWeb = Lire-Valeur "Dossier racine du site (DocumentRoot du port 80)" $racineWeb
  } while (-not $racineWeb -or -not (Test-Path $racineWeb))
  Ecrire-Info "Test : dépôt d'un fichier dans $racineWeb\.well-known\acme-challenge et lecture par http://$domaine/ ..."
  if (Tester-Defi $domaine $racineWeb) {
    if ($viaReseauInterne) {
      Ecrire-Ok "Le dossier est bien servi par Apache."
      Ecrire-Attention "Ce test est passé par le réseau interne : il ne prouve pas que le port 80 est ouvert depuis Internet."
      Ecrire-Attention "Le vérifier depuis un téléphone en 4G (hors Wi-Fi interne) : http://$domaine/ doit répondre."
    } else {
      Ecrire-Ok "Le dossier est bien servi : Let's Encrypt pourra valider le domaine."
    }
  } else {
    Ecrire-Attention "Le fichier de test n'a pas pu être relu."
    Ecrire-Attention "Causes possibles : mauvais dossier, port 80 fermé, règle de réécriture vers index.html, ou ce serveur ne peut pas se joindre lui-même par son adresse publique."
    if (-not (Confirmer "Continuer quand même ?" $false)) { return }
  }

  # 5. Backend Node (HTTPS direct, variables SSL_KEY_PATH / SSL_CERT_PATH)
  Ecrire-Titre "5. Backend Node"
  $pm2 = [pscustomobject]@{ Actif = $false; Nom = ''; Chemin = ''; Home = '' }
  $fichierEnv = Lire-Valeur "Fichier .env du backend" ([IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.env')))
  while ($fichierEnv -and -not (Test-Path $fichierEnv)) {
    Ecrire-Attention "Fichier introuvable : $fichierEnv"
    $fichierEnv = Lire-Valeur "Chemin du .env de pares-backend (Entrée = ignorer le backend)"
  }
  $valeursEnv = Lire-FichierEnv $fichierEnv
  if ($valeursEnv['SSL_KEY_PATH'] -and $valeursEnv['SSL_CERT_PATH']) {
    Ecrire-Info "Le backend sert lui-même du HTTPS :"
    Ecrire-Info "  SSL_CERT_PATH = $($valeursEnv['SSL_CERT_PATH'])"
    Ecrire-Info "  SSL_KEY_PATH  = $($valeursEnv['SSL_KEY_PATH'])"
    if (Confirmer "Remplacer aussi ces fichiers ?") {
      $destinations.Add([pscustomobject]@{ Source = 'complet'; Cible = [IO.Path]::GetFullPath($valeursEnv['SSL_CERT_PATH']) })
      $destinations.Add([pscustomobject]@{ Source = 'cle'; Cible = [IO.Path]::GetFullPath($valeursEnv['SSL_KEY_PATH']) })
      $commandePm2 = Get-Command pm2 -ErrorAction SilentlyContinue
      if ($commandePm2) {
        $pm2.Actif = $true
        $pm2.Nom = Lire-Valeur "Nom du process PM2 du backend" 'portail_sonabhy'
        $pm2.Chemin = $commandePm2.Source
        $pm2.Home = if ($env:PM2_HOME) { $env:PM2_HOME } else { Join-Path $env:USERPROFILE '.pm2' }
      } else {
        Ecrire-Attention "pm2 introuvable : redémarrer le backend à la main après l'installation."
      }
    }
  } else {
    Ecrire-Info "Pas de SSL_KEY_PATH / SSL_CERT_PATH : le backend passe par Apache, rien à faire de ce côté."
  }

  # Une même cible ne doit être écrite qu'une fois
  $destinations = @($destinations | Group-Object Cible | ForEach-Object { $_.Group[0] })
  if ($destinations.Count -eq 0) {
    $dossierSortie = Lire-Valeur "Aucun fichier à remplacer. Dossier où copier le certificat" (Join-Path $DossierPares 'certificat')
    $destinations = @(
      [pscustomobject]@{ Source = 'complet'; Cible = (Join-Path $dossierSortie 'fullchain.pem') },
      [pscustomobject]@{ Source = 'cle'; Cible = (Join-Path $dossierSortie 'privkey.pem') }
    )
  }

  # 6. Obtention du certificat
  Ecrire-Titre "6. Obtention du certificat"
  if (Confirmer "Faire d'abord un essai sur le serveur de test de Let's Encrypt (conseillé : évite les limites en cas d'échec) ?") {
    $essai = Obtenir-Certificat $domaine $email $racineWeb 'LE_STAGE'
    Ecrire-Ok "Essai réussi (certificat de test, non installé, jusqu'au $($essai.NotAfter))."
  }
  $certificat = Obtenir-Certificat $domaine $email $racineWeb 'LE_PROD'
  Ecrire-Ok "Certificat obtenu pour $domaine, valable jusqu'au $($certificat.NotAfter)."
  Ecrire-Info "Fichiers d'origine : $(Split-Path $certificat.CertFile -Parent)"

  # 7. Installation
  Ecrire-Titre "7. Installation"
  Ecrire-Info "Fichiers qui vont être remplacés (l'ancien est gardé à côté en *.avant-AAAAMMJJ-HHMMSS) :"
  foreach ($d in $destinations) { Ecrire-Info "  $($d.Cible)  <-  $($d.Source)" }
  if (-not (Confirmer "Remplacer ces fichiers ?")) {
    Ecrire-Attention "Rien n'a été remplacé. Le certificat reste disponible dans $(Split-Path $certificat.CertFile -Parent)."
    return
  }
  $sauvegardes = Installer-Fichiers $certificat $destinations

  if ($racineApache) {
    $test = Tester-ConfigApache $racineApache
    if (-not $test.Ok) {
      Ecrire-Erreur "Apache refuse la configuration avec le nouveau certificat :"
      Write-Host $test.Sortie
      Restaurer-Fichiers $sauvegardes
      return
    }
    Ecrire-Ok "Configuration Apache valide (httpd -t)."
  }

  # 8. Redémarrages (uniquement avec votre accord)
  Ecrire-Titre "8. Prise en compte du nouveau certificat"
  if ($racineApache) {
    if ($serviceApache) {
      if (Confirmer "Redémarrer le service $serviceApache maintenant (coupure de quelques secondes) ?") { Redemarrer-ServiceApache $serviceApache }
      else { Ecrire-Attention "Apache garde l'ancien certificat jusqu'à son prochain redémarrage." }
    } else {
      Ecrire-Info "Redémarrez Apache dans le XAMPP Control Panel (Stop puis Start)."
      Read-Host "Appuyez sur Entrée une fois Apache redémarré" | Out-Null
    }
  }
  if ($pm2.Actif) {
    if (Confirmer "Redémarrer le backend PM2 « $($pm2.Nom) » maintenant ?") { Redemarrer-Pm2 $pm2 }
    else { Ecrire-Attention "Le backend garde l'ancien certificat jusqu'à son prochain redémarrage." }
  }

  $enLigne = Lire-CertificatEnLigne $domaine 443
  if ($enLigne) {
    if ($enLigne.Thumbprint -eq $certificat.Thumbprint) {
      Ecrire-Ok "Le port 443 sert le nouveau certificat (valable jusqu'au $($enLigne.NotAfter))."
    } else {
      Ecrire-Attention "Le port 443 sert encore un autre certificat (valable jusqu'au $($enLigne.NotAfter)) : Apache a-t-il bien redémarré ?"
    }
  } else {
    Ecrire-Attention "Impossible de lire le certificat servi sur 127.0.0.1:443."
  }

  # 9. Renouvellement automatique
  Ecrire-Titre "9. Renouvellement automatique"
  $config = [pscustomobject]@{
    Domaine       = $domaine
    RacineApache  = $racineApache
    ServiceApache = $serviceApache
    Destinations  = $destinations
    Pm2           = $pm2
  }
  $config | ConvertTo-Json -Depth 5 | Set-Content -Path $FichierConfig -Encoding UTF8
  Ecrire-Ok "Configuration enregistrée : $FichierConfig"

  if (Confirmer "Créer la tâche planifiée « $NomTache » (chaque jour à 03:30, compte SYSTEM) ?") {
    Copy-Item $PSCommandPath $ScriptInstalle -Force
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$ScriptInstalle`" -Renouveler"
    $declencheur = New-ScheduledTaskTrigger -Daily -At '03:30'
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $reglages = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1)
    Register-ScheduledTask -TaskName $NomTache -Action $action -Trigger $declencheur -Principal $principal -Settings $reglages `
      -Description "Renouvelle le certificat Let's Encrypt de $domaine (script $ScriptInstalle)." -Force | Out-Null
    Ecrire-Ok "Tâche planifiée créée. Journal : $FichierJournal"
    Ecrire-Info "Test immédiat possible : Start-ScheduledTask -TaskName '$NomTache'"
  }

  Write-Host ''
  Ecrire-Ok "Terminé. Les utilisateurs qui voient une page blanche doivent recharger la page (Ctrl+F5)."
}

# ─── Point d'entrée ──────────────────────────────────────────────────────────

if ($Renouveler) {
  Lancer-Renouvellement
} else {
  try {
    Lancer-Installation
  } catch {
    Ecrire-Erreur $_.Exception.Message
  }
  Write-Host ''
  Read-Host "Appuyez sur Entrée pour fermer" | Out-Null
}
