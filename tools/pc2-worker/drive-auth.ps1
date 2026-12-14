# The worker's own Google identity (a service account that can open only the folders shared with it). Runs AS the worker.
#   -Init           makes the key once, inside Windows' key store for this account and not exportable, and writes the PUBLIC certificate to
#                   -Out. Only that public half ever leaves the PC: the owner uploads it to the service account. Prints the expiry date.
#   -Init -Next     makes a second key before the first one expires. Until Google knows it, sign-in goes on with the first one.
#   -Email <...>    prints a Google access token (about 1 hour) to the calling process. Never log or store it.
# Nothing here is a secret in a file, in an argument or in the environment.
param([switch]$Init, [switch]$Next, [string]$Out, [string]$Email)
$ErrorActionPreference = 'Stop'
$subject = "CN=$env:USERNAME drive"
$certs = @(Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq $subject -and $_.HasPrivateKey -and $_.NotAfter -gt (Get-Date) } | Sort-Object NotAfter) # the oldest valid one first
function ConvertTo-B64Url([byte[]]$Bytes) { [Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_') }
try {
  if ($Init) {
    $cert = if ($Next) { if ($certs.Count -gt 1) { $certs[-1] } } elseif ($certs.Count) { $certs[0] }
    if (-not $cert) {
      $cert = New-SelfSignedCertificate -Subject $subject -CertStoreLocation Cert:\CurrentUser\My -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 `
        -KeyExportPolicy NonExportable -KeyUsage DigitalSignature -Provider 'Microsoft Software Key Storage Provider' -NotAfter (Get-Date).AddYears(2)
    }
    $b64 = [Convert]::ToBase64String($cert.RawData) -replace '(.{64})', "`$1`n"
    [IO.File]::WriteAllText($Out, "-----BEGIN CERTIFICATE-----`n$($b64.TrimEnd())`n-----END CERTIFICATE-----`n")
    [Console]::Out.Write($cert.NotAfter.ToUniversalTime().ToString('yyyy-MM-dd')); exit 0
  }
  if ($Email -notmatch '^[a-z0-9-]{6,30}@[a-z0-9-]{6,30}\.iam\.gserviceaccount\.com$') { throw 'bad account name' }
  if (-not $certs.Count) { throw 'no key' }
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $head = ConvertTo-B64Url ([Text.Encoding]::UTF8.GetBytes('{"alg":"RS256","typ":"JWT"}'))
  $claims = @{ iss = $Email; scope = 'https://www.googleapis.com/auth/drive'; aud = 'https://oauth2.googleapis.com/token'; iat = $now; exp = $now + 3600 } | ConvertTo-Json -Compress
  $part = "$head.$(ConvertTo-B64Url ([Text.Encoding]::UTF8.GetBytes($claims)))"
  # Newest first: as soon as Google knows the new key it is used; until then Google refuses it and the older one is tried.
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  for ($i = $certs.Count - 1; $i -ge 0; $i--) { try {
  $rsa = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($certs[$i])
  $sig = $rsa.SignData([Text.Encoding]::ASCII.GetBytes($part), [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $r = Invoke-RestMethod -Method Post -Uri 'https://oauth2.googleapis.com/token' -TimeoutSec 15 -Body @{ grant_type = 'urn:ietf:params:oauth:grant-type:jwt-bearer'; assertion = "$part.$(ConvertTo-B64Url $sig)" }
  [Console]::Out.Write($r.access_token); exit 0
  } catch { if ($i -eq 0) { throw } } }
} catch {
  # The kind of failure only: a response body could repeat what was sent.
  $code = if ($_.Exception.Response) { " HTTP $([int]$_.Exception.Response.StatusCode)" } else { '' }
  [Console]::Error.Write("$($_.Exception.GetType().Name)$code"); exit 1
}
