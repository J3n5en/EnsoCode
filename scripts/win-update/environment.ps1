# 切换 Defender 实时扫描并记下机器情况。GitHub 的 runner 默认关着实时扫描，还排除了整个盘
param([ValidateSet('on', 'off')][string]$Defender)

if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Defender changes require a disposable GitHub-hosted Windows runner'
}
$ErrorActionPreference = 'Stop'

if ($Defender -eq 'on') {
  $preference = Get-MpPreference
  foreach ($path in $preference.ExclusionPath) { Remove-MpPreference -ExclusionPath $path }
  foreach ($process in $preference.ExclusionProcess) { Remove-MpPreference -ExclusionProcess $process }
  foreach ($extension in $preference.ExclusionExtension) { Remove-MpPreference -ExclusionExtension $extension }
}
Set-MpPreference -DisableRealtimeMonitoring ($Defender -eq 'off')
Start-Sleep -Seconds 10

$os = Get-CimInstance Win32_OperatingSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$status = Get-MpComputerStatus
$preference = Get-MpPreference
$report = @(
  "- Windows: $($os.Caption) $($os.Version)"
  "- CPU: $($cpu.Name), $($env:NUMBER_OF_PROCESSORS) logical processors"
  "- Memory: $([math]::Round($os.TotalVisibleMemorySize / 1MB)) GB"
  "- Disk: $((Get-PhysicalDisk | ForEach-Object { "$($_.FriendlyName) $($_.MediaType) $($_.BusType) $([math]::Round($_.Size / 1GB)) GB" }) -join '; ')"
  "- TEMP: $env:TEMP, LOCALAPPDATA: $env:LOCALAPPDATA"
  "- Defender real-time protection: $($status.RealTimeProtectionEnabled), antivirus: $($status.AntivirusEnabled), mode: $($status.AMRunningMode), signatures: $($status.AntivirusSignatureVersion)"
  "- Defender exclusions: $((@($preference.ExclusionPath) + @($preference.ExclusionProcess) + @($preference.ExclusionExtension) | Where-Object { $_ }) -join ', ')"
)
$report | Write-Output
$report | Out-File -Append -Encoding utf8 $env:GITHUB_STEP_SUMMARY
if ($status.RealTimeProtectionEnabled -ne ($Defender -eq 'on')) {
  throw "Defender real-time protection could not be turned $Defender"
}
