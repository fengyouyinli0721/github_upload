# Optional companion for the DSH plugin. Runs only as the signed-in user.
[CmdletBinding()]
param([switch]$Uninstall)

$ErrorActionPreference = 'Stop'
$name = 'DSH-GitHub-AutoPush-Daily'
if ($Uninstall) {
    Unregister-ScheduledTask -TaskName $name -Confirm:$false
    return
}

$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$cli = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'codex-autopush.mjs')).Path
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
# Use a hidden console, without elevation, passwords, or changes to execution policy.
$command = "& '$($node.Replace("'", "''"))' '$($cli.Replace("'", "''"))' --daily-check; exit `$LASTEXITCODE"
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" `
    -Argument "-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command `"$command`"" -WorkingDirectory $PSScriptRoot
$triggers = @(
    New-ScheduledTaskTrigger -AtLogOn -User $user
    New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 15)
)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 10)
Register-ScheduledTask -TaskName $name -Principal $principal -Action $action -Trigger $triggers `
    -Settings $settings -Description 'Check DSH GitHub AutoPush queue and optional daily fallback while signed in.' -Force
