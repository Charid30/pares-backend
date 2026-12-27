<#
.SYNOPSIS
  Certificat Let's Encrypt pour portail.sonabhy.bf par le port 443 (sans le port 80), avec renouvellement
  automatique : utilise le module mod_md d'Apache (validation tls-alpn-01).

.DESCRIPTION
  À lancer en administrateur sur le serveur. Le port 443 public doit arriver sur Apache (c'est déjà le cas) et
  le serveur doit pouvoir sortir en HTTPS vers Let's Encrypt.
    1. vérifie : modules mod_md / mod_watchdog, DNS, accès à Let's Encrypt ;
    2. après confirmation, sauvegarde httpd.conf et httpd-vhosts.conf (C:\ProgramData\PARES-Certificat\apache-avant-*),
       active les modules et ajoute un bloc de configuration ; le site indicateur n'est pas touché ;
    3. vérifie la configuration (httpd -t) ; en cas d'erreur, remet tout en place ;
    4. redémarre Apache sur confirmation : mod_md demande alors le certificat, en arrière-plan ;
    5. attend le certificat, puis redémarre Apache sur confirmation pour l'activer et vérifie ce qui est servi ;
    6. crée une tâche planifiée qui active les renouvellements (Apache doit redémarrer pour les prendre en compte).

  Tant que le certificat n'est pas obtenu, Apache continue de servir le certificat actuel.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\letsencrypt-port443.ps1

.EXAMPLE
  # Revenir à la configuration d'avant (dernière sauvegarde)
  powershell -NoProfile -ExecutionPolicy Bypass -File .\letsencrypt-port443.ps1 -Annuler
#>
[CmdletBinding()]
param(
  [switch]$Annuler
)

$ErrorActionPreference = 'Stop'

$DossierPares = Join-Path $env:ProgramData 'PARES-Certificat'
$NomTache = 'PARES - Activation du certificat (mod_md)'
$MarqueDebut = '# >>> PARES Let''s Encrypt (mod_md) - bloc ajoute par letsencrypt-port443.ps1'
$MarqueFin = '# <<< PARES Let''s Encrypt (mod_md)'
$Encodage = [Text.Encoding]::GetEncoding(1252)   # relecture / réécriture à l'identique des fichiers de XAMPP

function Ecrire-Titre([string]$texte) { Write-Host ''; Write-Host "=== $texte ===" -ForegroundColor Cyan }
function Ecrire-Ok([string]$texte) { Write-Host "  [OK] $texte" -ForegroundColor Green }
function Ecrire-Info([string]$texte) { Write-Host "  $texte" }
function Ecrire-Attention([string]$texte) { Write-Host "  [!] $texte" -ForegroundColor Yellow }
function Ecrire-Erreur([string]$texte) { Write-Host "  [X] $texte" -ForegroundColor Red }

function Lire-Valeur([string]$question, [string]$defaut = '') {
  $invite = if ($defaut) { "$question [$defaut]" } else { $question }
  $reponse = [string](Read-Host $invite)
  if ([string]::IsNullOrWhiteSpace($reponse)) { return $defaut }
  return $reponse.Trim().Trim('"')
}

function Confirmer([string]$question, [bool]$defautOui = $false) {
  $suffixe = if ($defautOui) { '(O/n)' } else { '(o/N)' }
  while ($true) {
    $reponse = ([string](Read-Host "$question $suffixe")).Trim().ToLower()
    if ($reponse -eq '') { return $defautOui }
    if ($reponse -in 'o', 'oui', 'y', 'yes') { return $true }
    if ($reponse -in 'n', 'non', 'no') { return $false }
  }
}

function Test-Administrateur {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Lire-Conf([string]$chemin) { return [IO.File]::ReadAllText($chemin, $Encodage) }
function Ecrire-Conf([string]$chemin, [string]$texte) { [IO.File]::WriteAllText($chemin, $texte, $Encodage) }

function Tester-ConfigApache([string]$racineApache) {
  $sortie = cmd /c "`"$racineApache\bin\httpd.exe`" -t 2>&1"
  return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Sortie = ($sortie -join "`n") }
}

# Active un module dans httpd.conf : retire le # s'il est commenté, sinon ajoute la ligne après le dernier LoadModule.
function Activer-Module([string]$texte, [string]$nom, [string]$fichier) {
  if ($texte -match "(?m)^\s*LoadModule\s+$nom\s") { return $texte }
  $motif = "(?m)^\s*#\s*(LoadModule\s+$nom\s+\S+)"
  if ($texte -match $motif) { return [regex]::Replace($texte, $motif, '$1') }
  $dernier = [regex]::Matches($texte, '(?m)^\s*LoadModule\s.*$') | Select-Object -Last 1
  if (-not $dernier) { throw "Aucune ligne LoadModule dans httpd.conf." }
  return $texte.Insert($dernier.Index + $dernier.Length, "`r`nLoadModule $nom modules/$fichier")
}

# Texte du bloc mod_md, ajouté en tête de httpd-vhosts.conf
function Ligne-CaBundle([string]$racineApache) {
  # Sous Windows, le curl de mod_md ne connaît aucune autorité : sans cette ligne, « Unsuccessful in contacting ACME server »
  return 'MDCACertificateFile "' + ((Join-Path $racineApache 'bin\curl-ca-bundle.crt') -replace '\\', '/') + '"'
}

function Bloc-ModMd([string[]]$domaines, [string]$email, [bool]$avecProtocols, [string]$racineApache) {
  $l = @($MarqueDebut, "MDCertificateAuthority https://acme-v02.api.letsencrypt.org/directory", (Ligne-CaBundle $racineApache), 'MDCertificateAgreement accepted',
    "MDContactEmail $email", 'MDCAChallenges tls-alpn-01', 'MDPrivateKeys RSA 2048', 'MDPortMap 80:- 443:443')
  if ($avecProtocols) { $l += 'Protocols http/1.1 acme-tls/1' }
  $l += "MDomain $($domaines -join ' ')"
  $l += $MarqueFin
  return ($l -join "`r`n") + "`r`n`r`n"
}

# Modifie les deux fichiers ; rend le nombre de lignes Protocols complétées. Sans effet si le bloc est déjà là.
function Modifier-Config([string]$racineApache, [string[]]$domaines, [string]$email) {
  $httpdConf = Join-Path $racineApache 'conf\httpd.conf'
  $vhosts = Join-Path $racineApache 'conf\extra\httpd-vhosts.conf'
  $h = Lire-Conf $httpdConf
  $h = Activer-Module $h 'watchdog_module' 'mod_watchdog.so'
  $h = Activer-Module $h 'md_module' 'mod_md.so'
  Ecrire-Conf $httpdConf $h

  $v = Lire-Conf $vhosts
  if ($v.Contains($MarqueDebut)) {
    # Bloc d'une version précédente du script : ajouter seulement le fichier des autorités
    if ($v -notmatch 'MDCACertificateFile') { Ecrire-Conf $vhosts ($v.Replace('MDCertificateAgreement accepted', (Ligne-CaBundle $racineApache) + "`r`nMDCertificateAgreement accepted")) }
    return $false
  }
  # Une directive Protocols existante doit accepter acme-tls/1, sinon la validation par le port 443 échoue
  $autres = @((Join-Path $racineApache 'conf\extra\httpd-ssl.conf'), $httpdConf, $vhosts) | Where-Object { Test-Path $_ }
  $protocolsVus = $false
  foreach ($f in $autres) {
    $t = Lire-Conf $f
    if ($t -match '(?m)^\s*Protocols\s') {
      $protocolsVus = $true
      $t2 = [regex]::Replace($t, '(?m)^(\s*Protocols\s+)(?!.*acme-tls/1)(.*?)\s*$', '$1$2 acme-tls/1')
      if ($t2 -ne $t) { Ecrire-Conf $f $t2 }
    }
  }
  $v = Lire-Conf $vhosts
  Ecrire-Conf $vhosts ((Bloc-ModMd $domaines $email (-not $protocolsVus) $racineApache) + $v)
  return $true
}

function Sauvegarder-Config([string]$racineApache) {
  $d = Join-Path $DossierPares ("apache-avant-" + (Get-Date -Format 'yyyyMMdd-HHmmss'))
  New-Item -ItemType Directory -Path $d -Force | Out-Null
  foreach ($r in 'conf\httpd.conf', 'conf\extra\httpd-vhosts.conf', 'conf\extra\httpd-ssl.conf') {
    $src = Join-Path $racineApache $r
    if (Test-Path $src) { Copy-Item $src (Join-Path $d (Split-Path $r -Leaf)) -Force }
  }
  return $d
}

function Restaurer-Config([string]$racineApache, [string]$sauvegarde) {
  Copy-Item (Join-Path $sauvegarde 'httpd.conf') (Join-Path $racineApache 'conf\httpd.conf') -Force
  Copy-Item (Join-Path $sauvegarde 'httpd-vhosts.conf') (Join-Path $racineApache 'conf\extra\httpd-vhosts.conf') -Force
  if (Test-Path (Join-Path $sauvegarde 'httpd-ssl.conf')) { Copy-Item (Join-Path $sauvegarde 'httpd-ssl.conf') (Join-Path $racineApache 'conf\extra\httpd-ssl.conf') -Force }
  Ecrire-Attention "Configuration d'Apache remise comme avant ($sauvegarde)."
}

function Service-Apache {
  $s = Get-Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'Apache*' } | Select-Object -First 1
  if (-not $s) { throw "Aucun service Apache* : ce script attend Apache installé en service (Apache2.4)." }
  return $s
}

function Lire-CertificatEnLigne([string]$domaine) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $client.Connect('127.0.0.1', 443)
    $rappel = [Net.Security.RemoteCertificateValidationCallback] { param($s, $c, $ch, $e) $true }
    $flux = New-Object Net.Security.SslStream($client.GetStream(), $false, $rappel)
    $flux.AuthenticateAsClient($domaine)
    $x = New-Object Security.Cryptography.X509Certificates.X509Certificate2($flux.RemoteCertificate)
    $flux.Dispose()
    return $x
  } catch { return $null } finally { $client.Close() }
}

function Dernieres-LignesMd([string]$racineApache, [int]$nombre = 6) {
  $log = Join-Path $racineApache 'logs\error.log'
  if (-not (Test-Path $log)) { return @() }
  return @(Get-Content $log -Tail 400 | Where-Object { $_ -match '\[md:(error|warn|notice)\]' } | Select-Object -Last $nombre)
}

function Creer-Tache([string]$racineApache, [string]$service, [string]$domaine) {
  # mod_md prépare le certificat renouvelé dans md\staging ; il n'est utilisé qu'après un redémarrage d'Apache
  $commande = "if (Test-Path '$racineApache\md\staging\$domaine\pubcert.pem') { & '$racineApache\bin\httpd.exe' -k restart -n '$service' }"
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -Command `"$commande`""
  $declencheur = New-ScheduledTaskTrigger -Daily -At '04:00'
  $compte = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $NomTache -Action $action -Trigger $declencheur -Principal $compte -Force | Out-Null
}

function Lancer-Annulation {
  $racineApache = Lire-Valeur "Dossier d'Apache (XAMPP)" 'C:\xampp\apache'
  $d = Get-ChildItem $DossierPares -Directory -Filter 'apache-avant-*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
  if (-not $d) { throw "Aucune sauvegarde dans $DossierPares." }
  if (-not (Confirmer "Remettre la configuration de $($d.Name) et redémarrer Apache ?")) { return }
  Restaurer-Config $racineApache $d.FullName
  $t = Tester-ConfigApache $racineApache
  if (-not $t.Ok) { Write-Host $t.Sortie; throw 'Configuration refusée : Apache n''a pas été redémarré.' }
  Restart-Service -Name (Service-Apache).Name -Force
  Ecrire-Ok 'Apache redémarré avec la configuration d''avant.'
  if (Get-ScheduledTask -TaskName $NomTache -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $NomTache -Confirm:$false; Ecrire-Ok 'Tâche planifiée retirée.' }
}

function Lancer {
  Ecrire-Titre "Let's Encrypt par le port 443 (mod_md)"
  if (-not (Test-Administrateur)) { throw "Lancer PowerShell en tant qu'administrateur." }

  $racineApache = Lire-Valeur "Dossier d'Apache (XAMPP)" 'C:\xampp\apache'
  $domaine = Lire-Valeur 'Nom du site' 'portail.sonabhy.bf'
  $domaines = @($domaine)
  if (Confirmer "Couvrir aussi www.$domaine ?" $true) { $domaines += "www.$domaine" }
  $email = ''
  while ($email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { $email = Lire-Valeur "Adresse e-mail de contact (avis d'expiration de Let's Encrypt)" }

  Ecrire-Titre '1. Vérifications'
  foreach ($m in 'mod_md.so', 'mod_watchdog.so', 'mod_ssl.so') {
    if (-not (Test-Path (Join-Path $racineApache "modules\$m"))) { throw "Module $m absent de $racineApache\modules : cette méthode n'est pas possible ici." }
  }
  Ecrire-Ok 'Modules mod_md et mod_watchdog présents.'
  if (-not (Test-Path (Join-Path $racineApache 'bin\curl-ca-bundle.crt'))) { throw "Fichier des autorités absent : $racineApache\bin\curl-ca-bundle.crt" }
  $service = (Service-Apache).Name
  Ecrire-Ok "Service Apache : $service"
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  try {
    [void](Invoke-WebRequest 'https://acme-v02.api.letsencrypt.org/directory' -UseBasicParsing -TimeoutSec 20)
    Ecrire-Ok 'Let''s Encrypt est joignable depuis ce serveur.'
  } catch {
    throw "Ce serveur n'arrive pas à joindre https://acme-v02.api.letsencrypt.org ($($_.Exception.Message)). Demander au service infra d'autoriser la sortie HTTPS vers ce site."
  }
  $config = Lire-Conf (Join-Path $racineApache 'conf\extra\httpd-vhosts.conf')
  if ($config -notmatch "(?m)^\s*ServerName\s+$([regex]::Escape($domaine))(:443)?\s*$") { throw "Aucun VirtualHost « ServerName $domaine » dans httpd-vhosts.conf." }
  $dejaFait = $config.Contains($MarqueDebut) -and $config.Contains('MDCACertificateFile')
  $cert = Lire-CertificatEnLigne $domaine
  if ($cert) { Ecrire-Info ("Certificat servi actuellement : {0}, jusqu'au {1:dd/MM/yyyy}" -f $cert.Issuer, $cert.NotAfter) }

  Ecrire-Titre '2. Changements prévus'
  if ($dejaFait) { Ecrire-Info 'La configuration mod_md est déjà en place : aucun fichier ne sera modifié.' }
  else {
    Ecrire-Info "- httpd.conf : activation de mod_watchdog et mod_md"
    Ecrire-Info "- httpd-vhosts.conf : bloc mod_md en tête de fichier ($($domaines -join ', '))"
    Ecrire-Info "- Le site indicateur et les autres réglages ne changent pas."
    Ecrire-Info "- Sauvegarde dans $DossierPares\apache-avant-*"
    if (-not (Confirmer 'Appliquer ces changements ?')) { Ecrire-Attention 'Arrêt : rien n''a été modifié.'; return }
  }

  $sauvegarde = $null
  if (-not $dejaFait) {
    $sauvegarde = Sauvegarder-Config $racineApache
    [void](Modifier-Config $racineApache $domaines $email)
    $test = Tester-ConfigApache $racineApache
    if (-not $test.Ok) {
      Ecrire-Erreur "Configuration refusée par Apache :"; Write-Host $test.Sortie
      Restaurer-Config $racineApache $sauvegarde
      throw 'Arrêt : Apache n''a pas été redémarré.'
    }
    Ecrire-Ok 'httpd -t : Syntax OK'

    Ecrire-Titre '3. Redémarrage d''Apache'
    if (-not (Confirmer "Redémarrer $service maintenant (coupure de quelques secondes) ?")) {
      Ecrire-Info "Modifications conservées. Relancer ce script pour redémarrer et suivre l'obtention du certificat."
      return
    }
    try {
      Restart-Service -Name $service -Force
      Start-Sleep -Seconds 3
      if ((Get-Service $service).Status -ne 'Running') { throw 'service arrêté après redémarrage' }
    } catch {
      Ecrire-Erreur "Apache n'a pas redémarré : $($_.Exception.Message)"
      Restaurer-Config $racineApache $sauvegarde
      Start-Service -Name $service
      throw 'Configuration d''avant remise en place.'
    }
    Ecrire-Ok 'Apache redémarré.'
  }

  Ecrire-Titre '4. Obtention du certificat'
  Ecrire-Info "mod_md contacte Let's Encrypt en arrière-plan (jusqu'à 5 minutes d'attente ici)."
  Ecrire-Info 'Ne pas cliquer dans la fenêtre : un clic met le script en pause ; Échap pour reprendre.'
  $pret = Join-Path $racineApache "md\staging\$domaine\pubcert.pem"
  $actif = Join-Path $racineApache "md\domains\$domaine\pubcert.pem"
  $limite = (Get-Date).AddMinutes(5)
  while ((Get-Date) -lt $limite -and -not (Test-Path $pret) -and -not (Test-Path $actif)) { Start-Sleep -Seconds 10; Write-Host '.' -NoNewline }
  Write-Host ''

  if (-not (Test-Path $pret) -and -not (Test-Path $actif)) {
    Ecrire-Erreur "Pas de certificat après 5 minutes. Le site continue avec le certificat actuel."
    Ecrire-Info "Derniers messages de mod_md (logs\error.log) :"
    Dernieres-LignesMd $racineApache | ForEach-Object { Ecrire-Info $_ }
    Ecrire-Info "mod_md continue d'essayer seul. Relancer ce script plus tard, ou revenir en arrière avec -Annuler."
    return
  }
  Ecrire-Ok 'Certificat obtenu.'
  if (Test-Path $pret) {
    Ecrire-Titre '5. Activation'
    if (Confirmer "Redémarrer $service pour utiliser le nouveau certificat ?" $true) {
      Restart-Service -Name $service -Force
      Start-Sleep -Seconds 3
      Ecrire-Ok 'Apache redémarré.'
    } else { Ecrire-Info 'Le certificat sera utilisé au prochain redémarrage d''Apache.' }
  }
  $servi = Lire-CertificatEnLigne $domaine
  if ($servi) { Ecrire-Info ("Certificat servi : {0}, jusqu'au {1:dd/MM/yyyy}" -f $servi.Issuer, $servi.NotAfter) }

  Ecrire-Titre '6. Renouvellement'
  Creer-Tache $racineApache $service $domaine
  Ecrire-Ok "Tâche « $NomTache » créée (chaque jour à 04:00, Apache redémarre seulement si un certificat renouvelé attend)."
  Ecrire-Titre 'Terminé'
  Ecrire-Info "Vérifier depuis un téléphone en 4G : https://$domaine (cadenas, émetteur Let's Encrypt)."
}

$journal = $null
try { New-Item -ItemType Directory -Path $DossierPares -Force | Out-Null; $journal = Join-Path $DossierPares ("letsencrypt-port443_{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss')); Start-Transcript -Path $journal -ErrorAction Stop | Out-Null } catch { $journal = $null }
$codeSortie = 0
try {
  if ($Annuler) { Lancer-Annulation } else { Lancer }
} catch {
  Ecrire-Erreur $_.Exception.Message
  $codeSortie = 1
} finally {
  if ($journal) { try { Stop-Transcript | Out-Null } catch {}; Ecrire-Info "Journal : $journal" }
  Read-Host "`nAppuyer sur Entrée pour fermer" | Out-Null
}
exit $codeSortie
