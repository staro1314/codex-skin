$ErrorActionPreference = 'Stop'
$repositoryRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$source = Join-Path $repositoryRoot 'windows\scripts\control-center-action.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Action script does not parse.' }
$function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-DreamSkinReconnect' }, $true)
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('skin-reconnect-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $fixture | Out-Null
Set-Content -LiteralPath (Join-Path $fixture 'reconnect-function.ps1') -Value $function.Extent.Text
Unblock-File -LiteralPath (Join-Path $fixture 'reconnect-function.ps1')
. (Join-Path $fixture 'reconnect-function.ps1')
Set-Content -LiteralPath (Join-Path $fixture 'start-dream-skin.ps1') -Value 'param([switch]$RequireUnpaused, [int]$OperationLockTimeoutMilliseconds) if (-not $RequireUnpaused) { throw "Pause guard missing" }; $global:reconnectStarts++'
Unblock-File -LiteralPath (Join-Path $fixture 'start-dream-skin.ps1')
$global:reconnectStarts = 0
$script:paused = $false
$script:savedState = [pscustomobject]@{ port = 9335; browserId = 'browser-a' }
$script:verified = [pscustomobject]@{ Identity = [pscustomobject]@{ BrowserId = 'browser-a' } }
$script:watcher = [pscustomobject]@{ Id = 42 }
function Test-DreamSkinPaused { param($StateRoot) return $script:paused }
function Read-DreamSkinState { param($Path) return $script:savedState }
function Get-DreamSkinVerifiedCdpIdentityForAnyRegistered { param($Port) return $script:verified }
function Get-DreamSkinRecordedInjectorProcess { param($State) return $script:watcher }
function Assert-Status($expected) {
  $actual = Invoke-DreamSkinReconnect -StateRoot $fixture -Paths ([pscustomobject]@{ Active = $fixture })
  if ($actual.status -ne $expected) { throw "Expected $expected, got $($actual.status)" }
}
try {
  Assert-Status 'already-connected'
  Assert-Status 'already-connected'
  if ($global:reconnectStarts -ne 0) { throw 'Healthy watcher was restarted.' }
  $script:paused = $true
  Assert-Status 'inactive'
  $script:paused = $false
  $script:verified = $null
  Assert-Status 'manual-start-required'
  if ($global:reconnectStarts -ne 0) { throw 'Unverified session was started.' }
  $script:verified = [pscustomobject]@{ Identity = [pscustomobject]@{ BrowserId = 'browser-a' } }
  $script:watcher = $null
  Assert-Status 'connected'
  $script:watcher = [pscustomobject]@{ Id = 42 }
  $script:verified.Identity.BrowserId = 'browser-b'
  Assert-Status 'connected'
  if ($global:reconnectStarts -ne 2) { throw 'Missing or replaced sessions did not reconnect.' }
  $script:savedState = $null
  Assert-Status 'manual-start-required'
  Write-Output 'Reconnect behavior: 7 scenarios passed.'
} finally {
  $resolvedFixture = [IO.Path]::GetFullPath($fixture)
  $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\') + '\'
  if (-not $resolvedFixture.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe fixture cleanup path.' }
  Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
  Remove-Variable reconnectStarts -Scope Global
}

# Exercise the shared identity guard, including PID reuse, without touching a
# real process. The stop function must use exactly the same guard as reconnect.
. (Join-Path $repositoryRoot 'windows\scripts\common-windows.ps1')
$script:startedAt = [datetime]::SpecifyKind([datetime]'2026-10-30T00:00:00', [DateTimeKind]::Utc)
$script:handle = [pscustomobject]@{ Id = 1234; StartTime = $script:startedAt; HasExited = $false }
$script:handle | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { param($timeout) $this.HasExited = $true }
$script:info = [pscustomobject]@{ ExecutablePath = 'C:\trusted\node.exe'; CommandLine = 'C:\trusted\node.exe C:\trusted\injector.mjs --watch --port 9335 --browser-id browser-a' }
$script:stopCalls = 0
function Get-Process { param($Id, $ErrorAction) return $script:handle }
function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) return $script:info }
function Stop-Process { param($InputObject, [switch]$Force, $ErrorAction) $script:stopCalls++ }
$state = [pscustomobject]@{
  injectorPid = 1234; injectorStartedAt = $script:startedAt.ToString('o')
  injectorPath = 'C:\trusted\injector.mjs'; nodePath = 'C:\trusted\node.exe'
  port = 9335; browserId = 'browser-a'
}
if ((Get-DreamSkinRecordedInjectorProcess -State $state).Id -ne 1234) { throw 'Valid watcher was rejected.' }
if ($script:stopCalls -ne 0) { throw 'Read-only identity check stopped a process.' }
foreach ($field in @('injectorStartedAt', 'nodePath', 'browserId')) {
  $old = $state.$field
  $state.$field = 'mismatch'
  $rejected = $false
  try { $null = Get-DreamSkinRecordedInjectorProcess -State $state } catch { $rejected = $true }
  $state.$field = $old
  if (-not $rejected) { throw "Identity mismatch accepted: $field" }
}
if (-not (Stop-DreamSkinRecordedInjector -State $state) -or $script:stopCalls -ne 1) { throw 'Validated stop no longer works.' }
$script:handle = $null
if ($null -ne (Get-DreamSkinRecordedInjectorProcess -State $state)) { throw 'Missing watcher was treated as live.' }
Write-Output 'Watcher identity: 6 scenarios passed.'
