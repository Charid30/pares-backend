<#
.SYNOPSIS
  Compare des fichiers de certificats, clés privées et demandes (CSR), et écrit un rapport texte.

.DESCRIPTION
  Lit les fichiers donnés (ou tous ceux des dossiers donnés) : .crt .cer .pem .p7b .key .csr .txt
  et dit, sans rien modifier :
    - ce que contient chaque fichier (certificat(s), clé privée, demande de certificat) ;
    - pour chaque certificat : site(s) couvert(s), émetteur, dates, expiré ou non ;
    - quel certificat va avec quelle clé et quelle demande (même clé publique) ;
    - si la chaîne est complète (certificat du site + intermédiaire) ;
    - en option, le certificat réellement servi par un site (-Site portail.sonabhy.bf).
  Le contenu des clés privées n'est jamais affiché ni recopié dans le rapport.
  Les fichiers .pfx / .p12 (protégés par mot de passe) sont seulement signalés.

  Rapport : rapport-certificats_AAAAMMJJ-HHMMSS.txt dans le premier dossier analysé (ou -Rapport).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\comparer-certificats.ps1
  # questions : dossiers ou fichiers à comparer, site à vérifier

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File .\comparer-certificats.ps1 -Chemins "C:\xampp\apache\conf\ssl.crt","C:\xampp\apache\conf\ssl.key" -Site portail.sonabhy.bf
#>
[CmdletBinding()]
param(
  [string[]]$Chemins,
  [string]$Site,
  [string]$Rapport,
  [string]$OpenSsl
)

$ErrorActionPreference = 'Stop'
$script:Lignes = New-Object System.Collections.Generic.List[string]

function Ecrire([string]$texte = '', [string]$couleur = '') {
  $script:Lignes.Add($texte)
  if ($couleur) { Write-Host $texte -ForegroundColor $couleur } else { Write-Host $texte }
}

function Trouver-OpenSsl {
  if ($OpenSsl -and (Test-Path $OpenSsl)) { return $OpenSsl }
  foreach ($c in 'C:\xampp\apache\bin\openssl.exe', 'C:\Program Files\Git\usr\bin\openssl.exe', 'C:\Program Files\OpenSSL-Win64\bin\openssl.exe') {
    if (Test-Path $c) { return $c }
  }
  $cmd = Get-Command openssl.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Lancer-OpenSsl([string[]]$arguments, [string]$entree = $null) {
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.FileName = $script:Openssl
  $info.Arguments = ($arguments | ForEach-Object { if ($_ -match '\s') { "`"$_`"" } else { $_ } }) -join ' '
  $info.UseShellExecute = $false; $info.RedirectStandardInput = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
  # « req » (lecture des CSR) exige un openssl.cnf : celui de XAMPP (apache\conf) s'il existe
  $cnf = Join-Path (Split-Path (Split-Path $script:Openssl -Parent) -Parent) 'conf\openssl.cnf'
  if (Test-Path $cnf) { $info.EnvironmentVariables['OPENSSL_CONF'] = $cnf } else { $info.EnvironmentVariables.Remove('OPENSSL_CONF') }
  $p = [Diagnostics.Process]::Start($info)
  if ($entree) { $p.StandardInput.Write($entree.TrimEnd() + "`n") }   # « req » exige un saut de ligne après END
  $p.StandardInput.Close()
  $sortie = $p.StandardOutput.ReadToEnd(); [void]$p.StandardError.ReadToEnd(); $p.WaitForExit()
  if ($p.ExitCode -ne 0) { return $null }
  return $sortie.Trim()
}

# Empreinte courte d'une clé publique (texte PEM) : sert à dire « va avec »
function Empreinte([string]$clePubliquePem) {
  if (-not $clePubliquePem) { return $null }
  $sha = [Security.Cryptography.SHA256]::Create()
  $h = $sha.ComputeHash([Text.Encoding]::ASCII.GetBytes(($clePubliquePem -replace '\s', '')))
  return (($h[0..7] | ForEach-Object { $_.ToString('X2') }) -join ':')
}

function Lire-Texte([string]$chemin) {
  $octets = [IO.File]::ReadAllBytes($chemin)
  if ($octets.Length -ge 2 -and (($octets[0] -eq 0xFF -and $octets[1] -eq 0xFE) -or ($octets[0] -eq 0xFE -and $octets[1] -eq 0xFF))) { return [IO.File]::ReadAllText($chemin) }
  return [Text.Encoding]::ASCII.GetString($octets)
}

function Nouveau-Certificat([byte[]]$der, [string]$fichier) {
  $x = New-Object Security.Cryptography.X509Certificates.X509Certificate2(,$der)
  $pem = "-----BEGIN CERTIFICATE-----`n" + [Convert]::ToBase64String($x.RawData, 'InsertLineBreaks') + "`n-----END CERTIFICATE-----"
  $noms = @()
  $san = $x.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.17' }
  if ($san) { $noms = @([regex]::Matches($san.Format($false), '(?:DNS Name|Nom DNS)=([^,\s]+)') | ForEach-Object { $_.Groups[1].Value }) }
  $estCa = $false
  $bc = $x.Extensions | Where-Object { $_.Oid.Value -eq '2.5.29.19' }
  if ($bc) { $estCa = ([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]$bc).CertificateAuthority }
  return [pscustomobject]@{
    Fichier = $fichier; X509 = $x; Noms = $noms; EstCa = $estCa; Racine = ($x.Subject -eq $x.Issuer)
    Empreinte = (Empreinte (Lancer-OpenSsl @('x509', '-noout', '-pubkey') $pem))
  }
}

# Analyse un fichier : rend la liste de ce qu'il contient
function Analyser-Fichier([IO.FileInfo]$f) {
  $elements = @()
  if ($f.Extension -in '.pfx', '.p12') { return @([pscustomobject]@{ Genre = 'PFX'; Fichier = $f.FullName }) }
  $texte = Lire-Texte $f.FullName
  foreach ($b in [regex]::Matches($texte, '-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----')) {
    $c = Nouveau-Certificat ([Convert]::FromBase64String(($b.Groups[1].Value -replace '\s', ''))) $f.FullName
    $c | Add-Member Genre 'CERT'; $elements += $c
  }
  foreach ($b in [regex]::Matches($texte, '-----BEGIN (?:NEW )?CERTIFICATE REQUEST-----[\s\S]+?-----END (?:NEW )?CERTIFICATE REQUEST-----')) {
    $pub = Lancer-OpenSsl @('req', '-noout', '-pubkey') $b.Value
    $sujet = Lancer-OpenSsl @('req', '-noout', '-subject') $b.Value
    $elements += [pscustomobject]@{ Genre = 'CSR'; Fichier = $f.FullName; Sujet = ($sujet -replace '^subject=\s*', ''); Empreinte = (Empreinte $pub) }
  }
  foreach ($b in [regex]::Matches($texte, '-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----')) {
    $chiffree = $b.Value -match 'ENCRYPTED|Proc-Type: 4,ENCRYPTED'
    $pub = if ($chiffree) { $null } else { Lancer-OpenSsl @('pkey', '-pubout', '-passin', 'pass:') $b.Value }
    $taille = if ($chiffree) { $null } else { ((Lancer-OpenSsl @('pkey', '-noout', '-text', '-passin', 'pass:') $b.Value) -split "`n" | Select-Object -First 1) -replace '^.*\((\d+) bit.*$', '$1 bits' }
    $elements += [pscustomobject]@{ Genre = 'CLE'; Fichier = $f.FullName; Chiffree = $chiffree; Taille = $taille; Empreinte = (Empreinte $pub) }
  }
  if ($elements.Count -eq 0 -and $texte -notmatch '-----BEGIN') {
    # Binaire : .cer DER ou .p7b
    try {
      $col = New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
      [byte[]]$octets = [IO.File]::ReadAllBytes($f.FullName)
      $col.Import($octets)
      foreach ($x in $col) { $c = Nouveau-Certificat $x.RawData $f.FullName; $c | Add-Member Genre 'CERT'; $elements += $c }
    } catch {}
  } elseif ($elements.Count -eq 0) {
    $p7 = [regex]::Match($texte, '-----BEGIN PKCS7-----([\s\S]+?)-----END PKCS7-----')
    if ($p7.Success) {
      $col = New-Object Security.Cryptography.X509Certificates.X509Certificate2Collection
      [byte[]]$octets = [Convert]::FromBase64String(($p7.Groups[1].Value -replace '\s', ''))
      $col.Import($octets)
      foreach ($x in $col) { $c = Nouveau-Certificat $x.RawData $f.FullName; $c | Add-Member Genre 'CERT'; $elements += $c }
    }
  }
  return $elements
}

function Lire-CertificatEnLigne([string]$nom) {
  $client = New-Object Net.Sockets.TcpClient
  try {
    $client.Connect($nom, 443)
    $rappel = [Net.Security.RemoteCertificateValidationCallback] { param($s, $c, $ch, $e) $true }
    $flux = New-Object Net.Security.SslStream($client.GetStream(), $false, $rappel)
    $flux.AuthenticateAsClient($nom)
    $x = New-Object Security.Cryptography.X509Certificates.X509Certificate2($flux.RemoteCertificate)
    $flux.Dispose()
    return $x
  } catch { return $null } finally { $client.Close() }
}

function Nom-Court($x) { if ($x.Subject -match 'CN=([^,]+)') { return $Matches[1] }; return $x.Subject }

# ─── Programme ───────────────────────────────────────────────────────────────

function Lancer {
  $script:Openssl = Trouver-OpenSsl
  if (-not $script:Openssl) { throw "openssl.exe introuvable (XAMPP : C:\xampp\apache\bin\openssl.exe). Préciser -OpenSsl <chemin>." }

  if (-not $Chemins) {
    $reponse = Read-Host 'Dossiers ou fichiers à comparer (séparés par ;)'
    $Chemins = @($reponse -split ';' | ForEach-Object { $_.Trim().Trim('"') } | Where-Object { $_ })
  }
  if (-not $Chemins) { throw 'Aucun chemin donné.' }
  # Avec « powershell -File », plusieurs chemins arrivent en une seule chaîne « a,b » : la découper
  $Chemins = @($Chemins | ForEach-Object { if (Test-Path $_) { $_ } else { $_ -split '[,;]' } } | ForEach-Object { $_.Trim().Trim('"') } | Where-Object { $_ })
  if (-not $PSBoundParameters.ContainsKey('Site') -and -not $Site) {
    $Site = ([string](Read-Host 'Site à vérifier en ligne, ex. portail.sonabhy.bf (Entrée pour ignorer)')).Trim()
  }

  $fichiers = @()
  foreach ($c in $Chemins) {
    if (-not (Test-Path $c)) { Write-Host "Introuvable : $c" -ForegroundColor Yellow; continue }
    if (Test-Path $c -PathType Container) {
      $fichiers += @(Get-ChildItem $c -File | Where-Object { $_.Extension -in '.crt', '.cer', '.pem', '.p7b', '.key', '.csr', '.txt', '.pfx', '.p12' -or $_.Name -match '\.(crt|cer|pem|key)\.' })
    } else { $fichiers += Get-Item $c }
  }
  $fichiers = @($fichiers | Sort-Object FullName -Unique)
  if ($fichiers.Count -eq 0) { throw 'Aucun fichier de certificat, de clé ou de demande dans ces chemins.' }

  $tous = @()
  foreach ($f in $fichiers) {
    try { $tous += @(Analyser-Fichier $f) } catch { $tous += [pscustomobject]@{ Genre = 'ERREUR'; Fichier = $f.FullName; Message = $_.Exception.Message } }
  }
  $certs = @($tous | Where-Object { $_.Genre -eq 'CERT' })
  $cles = @($tous | Where-Object { $_.Genre -eq 'CLE' })
  $csrs = @($tous | Where-Object { $_.Genre -eq 'CSR' })
  $maintenant = Get-Date

  Ecrire "RAPPORT DE COMPARAISON DES CERTIFICATS"
  Ecrire ("Date : {0:dd/MM/yyyy HH:mm}   Poste : {1}   Utilisateur : {2}" -f $maintenant, $env:COMPUTERNAME, $env:USERNAME)
  Ecrire "Chemins analysés : $($Chemins -join ' ; ')"
  Ecrire "Le contenu des clés privées n'est pas reproduit dans ce rapport."
  Ecrire ('=' * 78)

  # 1. Contenu de chaque fichier
  Ecrire ''; Ecrire '1. CONTENU DES FICHIERS' 'Cyan'
  foreach ($f in $fichiers) {
    $contenu = @($tous | Where-Object { $_.Fichier -eq $f.FullName })
    Ecrire ''; Ecrire "- $($f.FullName)  ($($f.Length) octets, modifié le $($f.LastWriteTime.ToString('dd/MM/yyyy HH:mm')))"
    if ($contenu.Count -eq 0) { Ecrire '    (rien de reconnu : ni certificat, ni clé, ni demande)'; continue }
    foreach ($e in $contenu) {
      switch ($e.Genre) {
        'CERT' {
          $role = if ($e.Racine -and $e.EstCa) { 'racine' } elseif ($e.EstCa) { 'intermédiaire' } elseif ($e.Racine) { 'certificat de site AUTO-SIGNÉ (avertissement dans les navigateurs)' } else { 'certificat de site' }
          $etat = if ($e.X509.NotAfter -lt $maintenant) { 'EXPIRÉ' } elseif ($e.X509.NotBefore -gt $maintenant) { 'PAS ENCORE VALABLE' } else { 'valable, ' + [int]($e.X509.NotAfter - $maintenant).TotalDays + ' jours restants' }
          Ecrire "    Certificat ($role) : $(Nom-Court $e.X509)"
          if ($e.Noms.Count) { Ecrire "      Noms couverts : $($e.Noms -join ', ')" }
          Ecrire "      Émetteur      : $(Nom-Court ([pscustomobject]@{ Subject = $e.X509.Issuer }))"
          Ecrire ("      Validité      : du {0:dd/MM/yyyy} au {1:dd/MM/yyyy}  -> {2}" -f $e.X509.NotBefore, $e.X509.NotAfter, $etat) $(if ($etat -like 'valable*') { '' } else { 'Yellow' })
          Ecrire "      Clé publique  : $($e.Empreinte)"
        }
        'CLE' {
          if ($e.Chiffree) { Ecrire '    Clé privée protégée par mot de passe (non comparée ; Apache ne peut pas l''utiliser telle quelle)' 'Yellow' }
          else { Ecrire "    Clé privée $($e.Taille) : clé publique $($e.Empreinte)" }
        }
        'CSR' { Ecrire "    Demande de certificat (CSR) : $($e.Sujet)"; Ecrire "      Clé publique  : $($e.Empreinte)" }
        'PFX' { Ecrire '    Fichier PFX/P12 (certificat + clé, protégé par mot de passe) : non analysé' 'Yellow' }
        'ERREUR' { Ecrire "    Illisible : $($e.Message)" 'Yellow' }
      }
    }
  }

  # 2. Correspondances clé <-> certificat <-> demande
  Ecrire ''; Ecrire ('=' * 78); Ecrire '2. QUEL CERTIFICAT VA AVEC QUELLE CLÉ' 'Cyan'
  $sites = @($certs | Where-Object { -not $_.EstCa })   # un certificat auto-signé (sujet = émetteur, pas une autorité) est un certificat de site
  $vus = @{}
  foreach ($c in $sites) {
    $cle = "$($c.X509.Thumbprint)|$($c.Fichier)"
    if ($vus.ContainsKey($c.X509.Thumbprint)) { continue }; $vus[$c.X509.Thumbprint] = $true
    $memes = @($sites | Where-Object { $_.X509.Thumbprint -eq $c.X509.Thumbprint } | ForEach-Object { Split-Path $_.Fichier -Leaf } | Select-Object -Unique)
    Ecrire ''
    Ecrire ("Certificat {0} (jusqu'au {1:dd/MM/yyyy}) - fichier(s) : {2}" -f (Nom-Court $c.X509), $c.X509.NotAfter, ($memes -join ', '))
    $clesOk = @($cles | Where-Object { $_.Empreinte -and $_.Empreinte -eq $c.Empreinte } | ForEach-Object { $_.Fichier } | Select-Object -Unique)
    $csrOk = @($csrs | Where-Object { $_.Empreinte -eq $c.Empreinte } | ForEach-Object { $_.Fichier } | Select-Object -Unique)
    if ($clesOk.Count) { foreach ($k in $clesOk) { Ecrire "    [OK] va avec la clé : $k" 'Green' } }
    else { Ecrire '    [X] AUCUNE clé analysée ne va avec ce certificat : il est inutilisable sans sa clé.' 'Red' }
    foreach ($r in $csrOk) { Ecrire "    [OK] émis pour la demande : $r" 'Green' }
    # Chaîne : intermédiaire présent quelque part ?
    $inter = @($certs | Where-Object { $_.EstCa -and $_.X509.Subject -eq $c.X509.Issuer } | ForEach-Object { Split-Path $_.Fichier -Leaf } | Select-Object -Unique)
    if ($c.Racine) { Ecrire '    [!] auto-signé : pas d''intermédiaire ; les navigateurs afficheront un avertissement.' 'Yellow' }
    elseif ($inter.Count) { Ecrire "    [OK] intermédiaire de l'émetteur présent dans : $($inter -join ', ')" 'Green' }
    else { Ecrire "    [!] intermédiaire « $(Nom-Court ([pscustomobject]@{ Subject = $c.X509.Issuer })) » absent : ajouter le fichier « avec chaîne » (fullchain / ca_bundle)." 'Yellow' }
  }
  foreach ($k in $cles | Where-Object { $_.Empreinte }) {
    if (-not ($sites | Where-Object { $_.Empreinte -eq $k.Empreinte })) {
      $csr = @($csrs | Where-Object { $_.Empreinte -eq $k.Empreinte } | ForEach-Object { Split-Path $_.Fichier -Leaf })
      $note = if ($csr.Count) { " (demande correspondante : $($csr -join ', ') - certificat pas encore reçu ?)" } else { '' }
      Ecrire ''; Ecrire "Clé $($k.Fichier) : aucun certificat analysé ne va avec elle$note" 'Yellow'
    }
  }

  # 3. Certificat servi en ligne
  if ($Site) {
    Ecrire ''; Ecrire ('=' * 78); Ecrire "3. CERTIFICAT SERVI PAR https://$Site" 'Cyan'
    $x = Lire-CertificatEnLigne $Site
    if (-not $x) { Ecrire "    Impossible de joindre $Site sur le port 443 depuis ce poste." 'Yellow' }
    else {
      $etat = if ($x.NotAfter -lt $maintenant) { 'EXPIRÉ' } else { 'valable' }
      Ecrire ("    {0}, émis par {1}, jusqu'au {2:dd/MM/yyyy} -> {3}" -f (Nom-Court $x), (Nom-Court ([pscustomobject]@{ Subject = $x.Issuer })), $x.NotAfter, $etat) $(if ($etat -eq 'valable') { 'Green' } else { 'Yellow' })
      $pareil = @($certs | Where-Object { $_.X509.Thumbprint -eq $x.Thumbprint } | ForEach-Object { $_.Fichier } | Select-Object -Unique)
      if ($pareil.Count) { Ecrire "    C'est le certificat des fichiers : $($pareil -join ', ')" }
      else { Ecrire '    Ce certificat ne fait partie d''aucun fichier analysé.' }
    }
  }

  # 4. Conclusion
  Ecrire ''; Ecrire ('=' * 78); Ecrire 'CONCLUSION' 'Cyan'
  $utilisables = @($sites | Where-Object { $c = $_; $c.X509.NotAfter -gt $maintenant -and ($cles | Where-Object { $_.Empreinte -eq $c.Empreinte }) } | Sort-Object { $_.X509.NotAfter } -Descending)
  if ($utilisables.Count) {
    $u = $utilisables[0]
    $k = ($cles | Where-Object { $_.Empreinte -eq $u.Empreinte } | Select-Object -First 1).Fichier
    Ecrire ("Paire prête à installer : certificat {0} (jusqu'au {1:dd/MM/yyyy}) + clé {2}" -f (Split-Path $u.Fichier -Leaf), $u.X509.NotAfter, $k) 'Green'
    Ecrire 'Installer avec installer-certificat.ps1 (il revérifie la paire avant de modifier Apache).'
  } else {
    Ecrire 'Aucune paire certificat valable + clé correspondante : ne rien installer.' 'Red'
  }

  $dossier = if ($Rapport) { Split-Path $Rapport -Parent } else { $p = $Chemins[0]; if (Test-Path $p -PathType Container) { $p } else { Split-Path $p -Parent } }
  $fichierRapport = if ($Rapport) { $Rapport } else { Join-Path $dossier ("rapport-certificats_{0}.txt" -f (Get-Date -Format 'yyyyMMdd-HHmmss')) }
  [IO.File]::WriteAllLines($fichierRapport, $script:Lignes, (New-Object Text.UTF8Encoding $true))
  Write-Host ''; Write-Host "Rapport écrit : $fichierRapport" -ForegroundColor Cyan
}

$codeSortie = 0
try { Lancer } catch { Write-Host "[X] $($_.Exception.Message)" -ForegroundColor Red; $codeSortie = 1 }
if (-not $PSBoundParameters.ContainsKey('Chemins')) { Read-Host "`nAppuyer sur Entrée pour fermer" | Out-Null }
exit $codeSortie
