param(
  [Parameter(Mandatory = $true)][string]$PfxPath,
  [Parameter(Mandatory = $true)][string]$CerPath,
  [Parameter(Mandatory = $true)][string]$Password,
  [switch]$Trust,
  [string]$Subject = 'CN=MOE Agent Local Dev'
)
$ErrorActionPreference = 'Stop'

$secure = ConvertTo-SecureString -String $Password -AsPlainText -Force
$candidates = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert -ErrorAction SilentlyContinue |
  Where-Object { $_.Subject -eq $Subject -and $_.NotAfter -gt (Get-Date) } |
  Sort-Object NotAfter -Descending

$cert = $null
foreach ($c in $candidates) {
  try {
    Export-PfxCertificate -Cert $c -FilePath $PfxPath -Password $secure -Force | Out-Null
    $cert = $c
    break
  } catch {
    # 旧证书的私钥可能已不可导出；尝试下一个/重新生成
  }
}

if (-not $cert) {
  # 清理同主题的不可导出旧证书，避免后续选择到不可导出的证书
  $candidates | ForEach-Object {
    try {
      Remove-Item -Path $_.PSPath -Force
    } catch {
      # 忽略清理失败
    }
  }
  $cert = New-SelfSignedCertificate `
    -Type CodeSigningCert `
    -Subject $Subject `
    -CertStoreLocation Cert:\CurrentUser\My `
    -KeyExportPolicy Exportable `
    -KeyAlgorithm RSA `
    -KeyLength 2048 `
    -HashAlgorithm SHA256 `
    -NotAfter (Get-Date).AddYears(5) `
    -FriendlyName 'MOE Agent Local Dev'
  Export-PfxCertificate -Cert $cert -FilePath $PfxPath -Password $secure -Force | Out-Null
}

Export-Certificate -Cert $cert -FilePath $CerPath -Force | Out-Null

if ($Trust) {
  $thumb = $cert.Thumbprint
  $trusted = Get-ChildItem Cert:\CurrentUser\Root -ErrorAction SilentlyContinue |
    Where-Object { $_.Thumbprint -eq $thumb }
  if (-not $trusted) {
    & certutil.exe -user -addstore -f Root $CerPath | Out-Null
    if ($LASTEXITCODE -ne 0) {
      Write-Warning "certutil addstore failed with exit code $LASTEXITCODE"
    }
  }
}

Write-Output "certificate thumbprint: $($cert.Thumbprint)"
