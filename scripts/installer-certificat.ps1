<#
.SYNOPSIS
  Installe un certificat reçu d'une autorité (ex. RapidSSL / DigiCert, fichier .pem) pour portail.sonabhy.bf
  dans l'Apache de XAMPP, avec vérifications et retour arrière automatique.

.DESCRIPTION
  Script interactif, à lancer en administrateur sur le serveur :
    1. lit le fichier reçu (.pem / .crt) : certificat du domaine + certificats intermédiaires, dates de validité ;
    2. lit la configuration d'Apache et propose les jeux SSL du domaine (sans toucher aux autres sites,
       ex. indicateur.sonabhy.bf) ;
    3. vérifie que la clé privée correspond au certificat (sinon : demande une autre clé ou s'arrête) ;
    4. après confirmation, sauvegarde les fichiers actuels (*.avant-AAAAMMJJ-HHMMSS) et installe :
         - fichier du certificat = certificat du domaine + intermédiaires (chaîne complète) ;
         - la ligne SSLCertificateChainFile du site est mise en commentaire (la chaîne est dans le certificat ;
           le fichier de chaîne lui-même, parfois partagé avec un autre site, n'est jamais modifié) ;
    5. vérifie la configuration (httpd -t) et remet tout en place en cas d'erreur ;
    6. redémarre Apache seulement si vous le confirmez, puis vérifie le certificat réellement servi.

  Rien n'est modifié avant la confirmation de l'étape 4.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\scripts\installer-certificat.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

# ─── Affichage et saisie (mêmes fonctions que certificat-letsencrypt.ps1) ─────

function Ecrire-Titre([string]$texte) { Write-Host ''; Write-Host "=== $texte ===" -ForegroundColor Cyan }
function Ecrire-Ok([string]$texte) { Write-Host "  [OK] $texte" -ForegroundColor Green }
function Ecrire-Info([string]$texte) { Write-Host "  $texte" }
function Ecrire-Attention([string]$texte) { Write-Host "  [!] $texte" -ForegroundColor Yellow }
function Ecrire-Erreur([string]$texte) { Write-Host "  [X] $texte" -ForegroundColor Red }

function Lire-Valeur([string]$question, [string]$defaut = '') {
  $invite = if ($defaut) { "$question [$defaut]" } else { $question }
  $reponse = Read-Host $invite
  if ([string]::IsNullOrWhiteSpace($reponse)) { return $defaut }
  return $reponse.Trim().Trim('"')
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

function Test-Administrateur {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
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

function Fichiers-ConfigApache([string]$racineApache) {
  $fichiers = @(Join-Path $racineApache 'conf\httpd.conf')
  $fichiers += @(Get-ChildItem (Join-Path $racineApache 'conf\extra') -Filter '*.conf' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
  return @($fichiers | Where-Object { Test-Path $_ })
}

# Jeux SSL de la configuration : un par VirtualHost (ou hors VirtualHost) ayant un SSLCertificateFile,
# avec son ServerName (même s'il est écrit après les directives SSL) et les numéros de ligne des directives.
function Lire-JeuxSsl([string]$racineApache) {
  $jeux = New-Object System.Collections.Generic.List[object]
  foreach ($fichier in Fichiers-ConfigApache $racineApache) {
    $lignes = [IO.File]::ReadAllLines($fichier)
    $bloc = $null
    for ($i = 0; $i -lt $lignes.Length; $i++) {
      $l = $lignes[$i].Trim()
      if ($l -eq '' -or $l.StartsWith('#')) { continue }
      if ($l -match '^<VirtualHost\s+([^>]+)>') { $bloc = [pscustomobject]@{ Fichier = $fichier; HoteVirtuel = $Matches[1]; ServerName = ''; Cert = $null; Cle = $null; Chaine = $null; LigneChaine = -1 }; continue }
      if ($l -match '^</VirtualHost>') { if ($bloc -and $bloc.Cert) { $jeux.Add($bloc) }; $bloc = $null; continue }
      if (-not $bloc) { continue }
      if ($l -match '^ServerName\s+(\S+)') { $bloc.ServerName = $Matches[1]; continue }
      if ($l -match '^SSLCertificateFile\s+(.+)$') { $bloc.Cert = Resoudre-CheminApache $Matches[1] $racineApache; continue }
      if ($l -match '^SSLCertificateKeyFile\s+(.+)$') { $bloc.Cle = Resoudre-CheminApache $Matches[1] $racineApache; continue }
      if ($l -match '^SSLCertificateChainFile\s+(.+)$') { $bloc.Chaine = Resoudre-CheminApache $Matches[1] $racineApache; $bloc.LigneChaine = $i; continue }
    }
  }
  return $jeux
}

function Tester-ConfigApache([string]$racineApache) {
  $httpd = Join-Path $racineApache 'bin\httpd.exe'
  $sortie = cmd /c "`"$httpd`" -t 2>&1"
  return [pscustomobject]@{ Ok = ($LASTEXITCODE -eq 0); Sortie = ($sortie -join "`n") }
}

# ─── Certificats (OpenSSL fourni avec XAMPP) ─────────────────────────────────

function Lancer-OpenSsl([string]$openssl, [string[]]$arguments, [string]$entree = $null) {
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $openssl
  $info.Arguments = ($arguments | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' '
  $info.UseShellExecute = $false; $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
  $info.EnvironmentVariables.Remove('OPENSSL_CONF')   # x509 / pkey n'en ont pas besoin
  $p = [Diagnostics.Process]::Start($info)
  if ($entree) { $p.StandardInput.Write($entree) }
  $p.StandardInput.Close()
  $sortie = $p.StandardOutput.ReadToEnd(); $erreur = $p.StandardError.ReadToEnd(); $p.WaitForExit()
  return [pscustomobject]@{ Ok = ($p.ExitCode -eq 0); Sortie = $sortie.Trim(); Erreur = $erreur.Trim() }
}

function Nouveau-Certificat([byte[]]$der) {
  $x509 = New-Object Security.Cryptography.X509Certificates.X509Certificate2(,$der)
  $base64 = [Convert]::ToBase64String($x509.RawData)
  $pem = "-----BEGIN CERTIFICATE-----`n" + (($base64 -split '(.{64})' | Where-Object { $_ }) -join "`n") + "`n-----END CERTIFICATE-----"
  $noms = @()
  $san = $x509.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.17' }
  if ($san) { $noms = @([regex]::Matches($san.Format($false), '(?:DNS Name|Nom DNS)=([^,\s]+)') | ForEach-Object { $_.Groups[1].Value }) }
  return [pscustomobject]@{ Pem = $pem; X509 = $x509; Noms = $noms; Racine = ($x509.Subject -eq $x509.Issuer) }
}

# Lit les certificats d'un fichier reçu : PEM (un ou plusieurs « BEGIN CERTIFICATE »), PKCS#7 en texte
# (« BEGIN PKCS7 »), ou binaire (.cer / .crt DER, .p7b). Rend le texte PEM + l'objet .NET de chacun.
function Lire-CertificatsPem([string]$chemin) {
  $octets = [IO.File]::ReadAllBytes($chemin)
  $texte = [Text.Encoding]::ASCII.GetString($octets)
  if ($octets.Length -ge 2 -and (($octets[0] -eq 0xFF -and $octets[1] -eq 0xFE) -or ($octets[0] -eq 0xFE -and $octets[1] -eq 0xFF))) {
    $texte = [IO.File]::ReadAllText($chemin)   # fichier enregistré en UTF-16 (Bloc-notes)
  }
  $liste = @()
  $blocs = [regex]::Matches($texte, '-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----')
  if ($blocs.Count -gt 0) {
    foreach ($b in $blocs) { $liste += Nouveau-Certificat ([Convert]::FromBase64String(($b.Groups[1].Value -replace '\s', ''))) }
    return ,$liste
  }
  $p7 = [regex]::Match($texte, '-----BEGIN PKCS7-----([\s\S]+?)-----END PKCS7-----')
  # [byte[]] : sans le type, PowerShell déroule le tableau rendu par « if » en object[] (refusé par Import)
  [byte[]]$binaire = if ($p7.Success) { [Convert]::FromBase64String(($p7.Groups[1].Value -replace '\s', '')) } else { $octets }
  try {
    $collection = New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
    $collection.Import($binaire)
    foreach ($c in $collection) { $liste += Nouveau-Certificat $c.RawData }
  } catch {
    throw "Fichier non reconnu comme certificat (PEM, CER, CRT ou P7B attendu) : $chemin"
  }
  return ,$liste
}

function Couvre-Domaine($certificat, [string]$domaine) {
  if ($certificat.Noms -contains $domaine) { return $true }
  return $certificat.X509.Subject -match "CN=$([regex]::Escape($domaine))(,|$)"
}

function Cle-Publique-Certificat([string]$openssl, [string]$pem) {
  return (Lancer-OpenSsl $openssl @('x509', '-noout', '-pubkey') $pem).Sortie
}

function Cle-Publique-Cle([string]$openssl, [string]$cheminCle) {
  $r = Lancer-OpenSsl $openssl @('pkey', '-in', $cheminCle, '-pubout')
  if (-not $r.Ok) { return $null }
  return $r.Sortie
}

# Lit le certificat réellement servi (connexion locale avec le nom du site, comme un navigateur).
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

function Ecrire-Certificat($x509) {
  Ecrire-Info ("    Sujet    : " + $x509.Subject)
  Ecrire-Info ("    Émetteur : " + $x509.Issuer)
  Ecrire-Info ("    Validité : du {0:dd/MM/yyyy} au {1:dd/MM/yyyy}" -f $x509.NotBefore, $x509.NotAfter)
}

# ─── Sauvegarde / retour arrière ─────────────────────────────────────────────

$script:Sauvegardes = @()
$script:Horodatage = Get-Date -Format 'yyyyMMdd-HHmmss'

function Sauvegarder([string]$chemin) {
  if ($script:Sauvegardes | Where-Object { $_.Cible -eq $chemin }) { return }
  $copie = $null
  if (Test-Path $chemin) { $copie = "$chemin.avant-$($script:Horodatage)"; Copy-Item $chemin $copie -Force }
  $script:Sauvegardes += [pscustomobject]@{ Cible = $chemin; Sauvegarde = $copie }
}

function Tout-Restaurer {
  foreach ($s in $script:Sauvegardes) {
    if ($s.Sauvegarde) { Copy-Item $s.Sauvegarde $s.Cible -Force } else { Remove-Item $s.Cible -Force -ErrorAction SilentlyContinue }
  }
  Ecrire-Attention "Anciens fichiers remis en place."
}

function Ecrire-Fichier([string]$chemin, [string]$texte) {
  # Fin de ligne Unix et pas de BOM : format attendu par Apache / OpenSSL
  [IO.File]::WriteAllText($chemin, ($texte -replace "`r`n", "`n"), (New-Object Text.UTF8Encoding $false))
}

# ─── Programme ───────────────────────────────────────────────────────────────

function Lancer {
  Ecrire-Titre "Installation d'un certificat reçu (RapidSSL, DigiCert…)"
  if (-not (Test-Administrateur)) { throw "Lancer PowerShell en tant qu'administrateur (clic droit > Exécuter en tant qu'administrateur)." }

  # 1. Apache et OpenSSL
  $racineApache = Lire-Valeur "Dossier d'Apache (XAMPP)" 'C:\xampp\apache'
  $httpd = Join-Path $racineApache 'bin\httpd.exe'
  $openssl = Join-Path $racineApache 'bin\openssl.exe'
  if (-not (Test-Path $httpd)) { throw "httpd.exe introuvable dans $racineApache\bin." }
  if (-not (Test-Path $openssl)) { throw "openssl.exe introuvable dans $racineApache\bin." }
  $domaine = Lire-Valeur 'Nom du site' 'portail.sonabhy.bf'

  # 2. Fichier reçu
  Ecrire-Titre '1. Certificat reçu'
  $proposition = @(
    (Join-Path $racineApache "conf\ssl.crt\$domaine.pem"),
    (Join-Path $env:USERPROFILE "Downloads\$domaine.pem"),
    (Join-Path $env:USERPROFILE "Desktop\$domaine.pem"),
    (Join-Path $env:USERPROFILE "Bureau\$domaine.pem")
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  while ($true) {
    $cheminPem = Lire-Valeur 'Chemin du fichier reçu (.pem, .crt, .cer, .p7b) ou du dossier qui le contient' $proposition
    if (-not $cheminPem -or -not (Test-Path $cheminPem)) { Ecrire-Erreur "Introuvable : $cheminPem"; continue }
    if (Test-Path $cheminPem -PathType Leaf) { break }
    # Un dossier : proposer les certificats qu'il contient (les clés .key ne sont pas des certificats)
    $candidats = @(Get-ChildItem $cheminPem -File | Where-Object { $_.Extension -in '.pem', '.crt', '.cer', '.p7b' } | Sort-Object LastWriteTime -Descending)
    if ($candidats.Count -eq 0) { Ecrire-Erreur "Aucun fichier .pem, .crt, .cer ou .p7b dans $cheminPem"; continue }
    if ($candidats.Count -eq 1) { $cheminPem = $candidats[0].FullName; Ecrire-Ok "Fichier trouvé : $cheminPem"; break }
    for ($i = 0; $i -lt $candidats.Count; $i++) { Ecrire-Info ("[{0}] {1}  ({2:dd/MM/yyyy HH:mm})" -f ($i + 1), $candidats[$i].Name, $candidats[$i].LastWriteTime) }
    $n = Lire-Valeur 'Numéro du fichier reçu' '1'
    if ($n -match '^\d+$' -and [int]$n -ge 1 -and [int]$n -le $candidats.Count) { $cheminPem = $candidats[[int]$n - 1].FullName; break }
    Ecrire-Erreur "Numéro invalide : $n"
  }
  $certificats = Lire-CertificatsPem $cheminPem
  if ($certificats.Count -eq 0) { throw "Aucun certificat (« BEGIN CERTIFICATE ») dans $cheminPem." }
  if ([IO.File]::ReadAllText($cheminPem) -match 'PRIVATE KEY') { Ecrire-Attention "Ce fichier contient aussi une clé privée : seuls les certificats en seront repris." }

  $feuille = $certificats | Where-Object { Couvre-Domaine $_ $domaine } | Select-Object -First 1
  if (-not $feuille) {
    $certificats | ForEach-Object { Ecrire-Certificat $_.X509 }
    throw "Aucun certificat de ce fichier ne couvre $domaine."
  }
  $intermediaires = @($certificats | Where-Object { $_ -ne $feuille -and -not $_.Racine })
  Ecrire-Ok "Certificat du site :"
  Ecrire-Certificat $feuille.X509
  if ($feuille.Noms.Count) { Ecrire-Info ("    Noms     : " + ($feuille.Noms -join ', ')) }
  $maintenant = Get-Date
  if ($feuille.X509.NotAfter -lt $maintenant) { throw "Ce certificat est déjà expiré." }
  if ($feuille.X509.NotBefore -gt $maintenant) { Ecrire-Attention "Ce certificat n'est valable qu'à partir du $($feuille.X509.NotBefore.ToString('dd/MM/yyyy HH:mm'))." }
  if ($intermediaires.Count -eq 0) {
    Ecrire-Attention "Aucun certificat intermédiaire dans ce fichier : certains navigateurs et téléphones refuseront le site."
    Ecrire-Attention "Télécharger chez l'autorité le fichier « avec chaîne » (PEM complet), puis relancer le script."
    if (-not (Confirmer 'Continuer quand même ?' $false)) { return }
  } else {
    foreach ($c in $intermediaires) { Ecrire-Ok ("Intermédiaire : " + $c.X509.Subject) }
  }
  $chaineComplete = (@($feuille.Pem) + @($intermediaires | ForEach-Object { $_.Pem })) -join "`n"

  # 3. Jeux SSL du site dans Apache
  Ecrire-Titre "2. Configuration d'Apache"
  $jeux = @(Lire-JeuxSsl $racineApache)
  if ($jeux.Count -eq 0) { throw "Aucun SSLCertificateFile dans la configuration d'Apache." }
  for ($i = 0; $i -lt $jeux.Count; $i++) {
    $j = $jeux[$i]
    Ecrire-Info ("[{0}] {1}  (VirtualHost {2}, {3})" -f ($i + 1), $(if ($j.ServerName) { $j.ServerName } else { '(sans ServerName)' }), $j.HoteVirtuel, (Split-Path $j.Fichier -Leaf))
    Ecrire-Info ("      certificat : {0}" -f $j.Cert)
    Ecrire-Info ("      clé        : {0}" -f $j.Cle)
    if ($j.Chaine) { Ecrire-Info ("      chaîne     : {0}" -f $j.Chaine) }
  }
  $parDefaut = @(for ($i = 0; $i -lt $jeux.Count; $i++) { if (($jeux[$i].ServerName -replace ':\d+$', '') -eq $domaine) { $i + 1 } }) -join ','
  if (-not $parDefaut) { Ecrire-Attention "Aucun VirtualHost n'a « ServerName $domaine » : choisir les numéros à la main." }
  while ($true) {
    $choix = Lire-Valeur "Numéros des jeux à mettre à jour pour $domaine (séparés par des virgules)" $parDefaut
    $numeros = @($choix -split '[,; ]+' | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ } | Where-Object { $_ -ge 1 -and $_ -le $jeux.Count } | Select-Object -Unique)
    if ($numeros.Count -gt 0) { break }
    Ecrire-Erreur "Indiquer au moins un numéro entre 1 et $($jeux.Count)."
  }
  $choisis = @($numeros | ForEach-Object { $jeux[$_ - 1] })
  $autres = @($jeux | Where-Object { $choisis -notcontains $_ })

  # Un fichier de certificat ou de clé partagé avec un autre site ne doit pas être remplacé
  foreach ($j in $choisis) {
    foreach ($a in $autres) {
      if ($a.Cert -eq $j.Cert -or $a.Cle -eq $j.Cle) {
        throw "Le fichier $($j.Cert) ou $($j.Cle) sert aussi à $($a.ServerName) : le remplacer casserait ce site. Arrêt sans modification."
      }
    }
  }

  # 4. Clé privée
  Ecrire-Titre '3. Clé privée'
  $clePubliqueCert = Cle-Publique-Certificat $openssl $feuille.Pem
  $cles = @($choisis | ForEach-Object { $_.Cle } | Select-Object -Unique)
  $nouvelleCle = $null
  foreach ($cle in $cles) {
    $cp = if (Test-Path $cle) { Cle-Publique-Cle $openssl $cle } else { $null }
    if ($cp -and $cp -eq $clePubliqueCert) { Ecrire-Ok "La clé $cle correspond au certificat." }
    else {
      Ecrire-Erreur "La clé actuelle ($cle) ne correspond pas à ce certificat."
      Ecrire-Info "Le certificat a été demandé avec une autre clé (fichier .key créé avec la demande de certificat / CSR)."
      while ($true) {
        $autre = Lire-Valeur 'Chemin de la bonne clé (.key), ou Entrée pour arrêter' ''
        if (-not $autre) { Ecrire-Attention 'Arrêt : rien n''a été modifié.'; return }
        if (-not (Test-Path $autre)) { Ecrire-Erreur "Fichier introuvable : $autre"; continue }
        $cp = Cle-Publique-Cle $openssl $autre
        if (-not $cp) { Ecrire-Erreur "Clé illisible (protégée par un mot de passe ? Apache ne peut pas l'utiliser au démarrage du service)."; continue }
        if ($cp -ne $clePubliqueCert) { Ecrire-Erreur 'Cette clé ne correspond pas non plus.'; continue }
        Ecrire-Ok "La clé $autre correspond au certificat : elle remplacera $cle."
        $nouvelleCle = $autre
        break
      }
    }
  }

  # 5. Récapitulatif et confirmation
  Ecrire-Titre '4. Changements prévus'
  foreach ($j in $choisis) {
    Ecrire-Info "- $($j.Cert)  <-  certificat du site + $($intermediaires.Count) intermédiaire(s)"
    if ($nouvelleCle) { Ecrire-Info "- $($j.Cle)  <-  $nouvelleCle" }
    if ($j.LigneChaine -ge 0) {
      $partage = @($autres | Where-Object { $_.Chaine -eq $j.Chaine } | ForEach-Object { $_.ServerName })
      $note = if ($partage.Count) { " (fichier partagé avec $($partage -join ', ') : non modifié)" } else { '' }
      Ecrire-Info "- $(Split-Path $j.Fichier -Leaf), ligne $($j.LigneChaine + 1) : SSLCertificateChainFile mis en commentaire$note"
    }
  }
  Ecrire-Info "Chaque fichier modifié est d'abord copié en *.avant-$($script:Horodatage)."
  if (-not (Confirmer 'Appliquer ces changements ?' $false)) { Ecrire-Attention 'Arrêt : rien n''a été modifié.'; return }

  # 6. Installation
  Ecrire-Titre '5. Installation'
  try {
    foreach ($j in $choisis) {
      Sauvegarder $j.Cert
      Ecrire-Fichier $j.Cert ($chaineComplete + "`n")
      Ecrire-Ok "$($j.Cert) remplacé."
      if ($nouvelleCle) { Sauvegarder $j.Cle; Copy-Item $nouvelleCle $j.Cle -Force; Ecrire-Ok "$($j.Cle) remplacée." }
    }
    # Lignes SSLCertificateChainFile : du bas vers le haut, fichier par fichier
    foreach ($groupe in ($choisis | Where-Object { $_.LigneChaine -ge 0 } | Group-Object Fichier)) {
      Sauvegarder $groupe.Name
      $lignes = [IO.File]::ReadAllLines($groupe.Name)
      foreach ($j in $groupe.Group) {
        $lignes[$j.LigneChaine] = '    # ' + $lignes[$j.LigneChaine].Trim() + "   # retiré le $(Get-Date -Format 'dd/MM/yyyy') : chaîne incluse dans le certificat"
      }
      [IO.File]::WriteAllLines($groupe.Name, $lignes)
      Ecrire-Ok "$(Split-Path $groupe.Name -Leaf) : SSLCertificateChainFile mis en commentaire."
    }
  } catch {
    Ecrire-Erreur $_.Exception.Message
    Tout-Restaurer
    throw 'Installation interrompue.'
  }

  $test = Tester-ConfigApache $racineApache
  if (-not $test.Ok) {
    Ecrire-Erreur "La configuration d'Apache est refusée :"
    Write-Host $test.Sortie
    Tout-Restaurer
    throw 'Installation annulée, Apache n''a pas été redémarré.'
  }
  Ecrire-Ok "httpd -t : Syntax OK"

  # 7. Redémarrage (seulement sur confirmation)
  Ecrire-Titre '6. Redémarrage d''Apache'
  $service = Get-Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'Apache*' } | Select-Object -First 1
  $empreinte = $feuille.X509.Thumbprint
  if (-not $service) {
    Ecrire-Attention "Aucun service Apache* : redémarrer Apache depuis le panneau XAMPP pour utiliser le nouveau certificat."
  } elseif (Confirmer "Redémarrer le service $($service.Name) maintenant (coupure de quelques secondes) ?" $false) {
    Restart-Service -Name $service.Name -Force
    Ecrire-Ok "Service $($service.Name) redémarré."
    Start-Sleep -Seconds 3
    $servi = Lire-CertificatEnLigne $domaine
    if ($servi -and $servi.Thumbprint -eq $empreinte) { Ecrire-Ok ("Le site sert le nouveau certificat (valable jusqu'au {0:dd/MM/yyyy})." -f $servi.NotAfter) }
    elseif ($servi) { Ecrire-Attention ("Le site sert encore un autre certificat (valable jusqu'au {0:dd/MM/yyyy})." -f $servi.NotAfter) }
    else { Ecrire-Attention "Impossible de lire le certificat servi sur 127.0.0.1:443." }
    foreach ($nom in @($autres | ForEach-Object { $_.ServerName -replace ':\d+$', '' } | Where-Object { $_ -and $_ -ne $domaine } | Select-Object -Unique)) {
      $c = Lire-CertificatEnLigne $nom
      if ($c) { Ecrire-Ok ("{0} répond toujours (certificat valable jusqu'au {1:dd/MM/yyyy})." -f $nom, $c.NotAfter) }
      else { Ecrire-Attention "$nom ne répond pas sur 127.0.0.1:443 : à vérifier." }
    }
  } else {
    Ecrire-Info "Apache utilisera le nouveau certificat à son prochain redémarrage (service $($service.Name))."
  }

  # La tâche Let's Encrypt (si elle a été créée) écraserait ce certificat
  if (Get-ScheduledTask -TaskName 'PARES - Renouvellement du certificat' -ErrorAction SilentlyContinue) {
    Ecrire-Attention "La tâche planifiée « PARES - Renouvellement du certificat » (Let's Encrypt) existe et pourrait remplacer ce certificat."
    if (Confirmer 'La désactiver ?' $true) { Disable-ScheduledTask -TaskName 'PARES - Renouvellement du certificat' | Out-Null; Ecrire-Ok 'Tâche désactivée.' }
  }

  Ecrire-Titre 'Terminé'
  Ecrire-Info "Vérifier depuis un téléphone en 4G : https://$domaine (cadenas, expiration le $($feuille.X509.NotAfter.ToString('dd/MM/yyyy')))."
  Ecrire-Info "Contrôle complet de la chaîne : https://www.ssllabs.com/ssltest/analyze.html?d=$domaine"
  Ecrire-Info "Retour arrière : recopier les fichiers *.avant-$($script:Horodatage) à leur place, puis redémarrer Apache."
}

# Journal de chaque lancement, et fenêtre gardée ouverte à la fin (sinon, lancé par double-clic ou par
# « powershell -File », la console se ferme avant qu'on ait pu lire le message d'erreur).
$dossierJournal = Join-Path $env:ProgramData 'PARES-Certificat'
New-Item -ItemType Directory -Path $dossierJournal -Force -ErrorAction SilentlyContinue | Out-Null
$journal = Join-Path $dossierJournal ("installer-certificat_{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$transcription = $false
try { Start-Transcript -Path $journal -ErrorAction Stop | Out-Null; $transcription = $true } catch {}

$codeSortie = 0
try {
  Lancer
} catch {
  Ecrire-Erreur $_.Exception.Message
  if ($_.InvocationInfo -and $_.InvocationInfo.ScriptLineNumber) { Ecrire-Info ("    (ligne {0} : {1})" -f $_.InvocationInfo.ScriptLineNumber, $_.InvocationInfo.Line.Trim()) }
  $codeSortie = 1
} finally {
  if ($transcription) { try { Stop-Transcript | Out-Null } catch {} ; Ecrire-Info "Journal : $journal" }
  Read-Host "`nAppuyer sur Entrée pour fermer" | Out-Null
}
exit $codeSortie
