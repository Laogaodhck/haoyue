param(
  [Parameter(Mandatory = $true)][string]$FromTag,
  [Parameter(Mandatory = $true)][string]$ToTag,
  [string]$Repo = "Laogaodhck/haoyue",
  [string]$DownloadBase = "",
  [string]$InstallDir = ""
)

$ErrorActionPreference = "Stop"
$token = $env:GH_TOKEN
if (-not $token) {
  $token = (gh auth token 2>$null)
}
if (-not $token) { throw "需要 GH_TOKEN 或已登录的 gh CLI 访问 GitHub Release API" }

$headers = @{ Authorization = "Bearer $token"; "User-Agent" = "haoyue-upgrade-smoke" }
$work = Join-Path $env:RUNNER_TEMP "haoyue-upgrade-smoke"
if (-not $env:RUNNER_TEMP) { $work = Join-Path ([System.IO.Path]::GetTempPath()) "haoyue-upgrade-smoke" }
if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Path $work | Out-Null
if (-not $InstallDir) { $InstallDir = Join-Path $work "installed" }

function Get-ReleaseAsset {
  param([string]$Tag, [string]$AssetName)
  $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/tags/$Tag" -Headers $headers
  $asset = $release.assets | Where-Object { $_.name -eq $AssetName } | Select-Object -First 1
  if (-not $asset) { throw "Release $Tag 缺少资产 $AssetName" }
  $target = Join-Path $work $Tag
  New-Item -ItemType Directory -Path $target -Force | Out-Null
  $file = Join-Path $target $AssetName
  $url = $asset.browser_download_url
  if ($DownloadBase) { $url = "$DownloadBase$url" }
  Invoke-WebRequest -Uri $url -OutFile $file -Headers @{ "User-Agent" = "haoyue-upgrade-smoke" }
  return $file
}

function Assert-Sha256 {
  param([string]$FilePath, [string]$SumsPath, [string]$AssetName)
  $line = Get-Content $SumsPath | Where-Object { $_ -match "\s\*?$([regex]::Escape($AssetName))$" } | Select-Object -First 1
  if (-not $line) { throw "SHA256SUMS 缺少 $AssetName" }
  $expected = ($line -split "\s+")[0].ToLowerInvariant()
  $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $FilePath).Hash.ToLowerInvariant()
  if ($actual -ne $expected) { throw "$AssetName SHA-256 不匹配：期望 $expected，实际 $actual" }
}

function Install-Setup {
  param([string]$Setup, [string]$TargetDir)
  $proc = Start-Process -FilePath $Setup -ArgumentList "/S", "/D=$TargetDir" -PassThru -Wait
  if ($proc.ExitCode -ne 0) { throw "安装器 $Setup 退出码 $($proc.ExitCode)" }
}

function Assert-InstalledVersion {
  param([string]$ExpectedVersion)
  $exe = Join-Path $InstallDir "haoyue-desktop.exe"
  if (-not (Test-Path $exe)) { throw "未找到安装后的 $exe" }
  $actual = (Get-Item $exe).VersionInfo.ProductVersion
  if ($actual -ne $ExpectedVersion) { throw "版本断言失败：期望 $ExpectedVersion，实际 $actual" }
  Write-Host "installed version verified: $actual"
}

function Assert-InstalledRuntimeBoots {
  param([int]$TimeoutSeconds = 60)
  $exe = Join-Path $InstallDir "haoyue-desktop.exe"
  $app = Start-Process -FilePath $exe -ArgumentList "--hidden" -PassThru
  try {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $child = $null
    while (-not $child -and (Get-Date) -lt $deadline) {
      if ($app.HasExited) { throw "安装后的应用提前退出：$($app.ExitCode)" }
      Start-Sleep -Milliseconds 500
      $child = Get-CimInstance Win32_Process -Filter "ParentProcessId=$($app.Id)" | Where-Object Name -eq "haoyue.exe" | Select-Object -First 1
    }
    if (-not $child) { throw "安装后的应用在 $TimeoutSeconds 秒内未拉起受管 Runtime" }
    if ($child.ExecutablePath -notlike "$InstallDir*") { throw "Runtime 从意外路径启动：$($child.ExecutablePath)" }
    Write-Host "installed runtime boot verified: $($child.ExecutablePath)"
  }
  finally {
    taskkill /PID $app.Id /T /F | Out-Null
    Start-Sleep -Milliseconds 500
  }
}

$fromVersion = $FromTag.TrimStart("v")
$toVersion = $ToTag.TrimStart("v")
$fromName = "Haoyue-Rust-Setup-$fromVersion-win-x64.exe"
$toName = "Haoyue-Rust-Setup-$toVersion-win-x64.exe"

Write-Host "== N-1 安装：$FromTag =="
$fromSetup = Get-ReleaseAsset -Tag $FromTag -AssetName $fromName
$fromSums = Get-ReleaseAsset -Tag $FromTag -AssetName "SHA256SUMS.txt"
Assert-Sha256 -FilePath $fromSetup -SumsPath $fromSums -AssetName $fromName
Install-Setup -Setup $fromSetup -TargetDir $InstallDir
Assert-InstalledVersion -ExpectedVersion $fromVersion
Assert-InstalledRuntimeBoots

Write-Host "== 升级安装：$FromTag -> $ToTag =="
$toSetup = Get-ReleaseAsset -Tag $ToTag -AssetName $toName
$toSums = Get-ReleaseAsset -Tag $ToTag -AssetName "SHA256SUMS.txt"
Assert-Sha256 -FilePath $toSetup -SumsPath $toSums -AssetName $toName
Install-Setup -Setup $toSetup -TargetDir $InstallDir
Assert-InstalledVersion -ExpectedVersion $toVersion
Assert-InstalledRuntimeBoots

$uninstaller = Join-Path $InstallDir "uninstall.exe"
if (Test-Path $uninstaller) { Start-Process -FilePath $uninstaller -ArgumentList "/S" -Wait }
Write-Host "upgrade smoke passed: $FromTag -> $ToTag"