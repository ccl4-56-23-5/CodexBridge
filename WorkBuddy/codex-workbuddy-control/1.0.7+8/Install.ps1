param([switch]$ManageShortcuts)

$ErrorActionPreference = 'Stop'
$codex = (Get-Command codex -CommandType Application | Select-Object -First 1).Source
$pluginManifest = Join-Path $PSScriptRoot 'plugins\codex-workbuddy-control\.codex-plugin\plugin.json'
$version = (Get-Content -LiteralPath $pluginManifest -Raw -Encoding UTF8 | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+\+\d+$') {
    throw 'Invalid WorkBuddy Control version in plugin manifest.'
}

$marketplace = Join-Path $env:LOCALAPPDATA "CodexWorkBuddy\$version"
$marketName = 'workbuddy-tools'
$pluginId = "codex-workbuddy-control@$marketName"
$registered = & $codex plugin marketplace list --json
if ($LASTEXITCODE -ne 0) { throw 'Codex could not list installed marketplaces.' }
$previous = ($registered | ConvertFrom-Json).marketplaces |
    Where-Object { $_.name -eq $marketName } | Select-Object -First 1
$previousRoot = if ($previous) { $previous.root -replace '^\\\\\?\\(?=[A-Za-z]:)', '' }
$replace = $previous -and $previousRoot -ne $marketplace
if ($replace) {
    $expectedParent = Join-Path $env:LOCALAPPDATA 'CodexWorkBuddy'
    if ((Split-Path -Parent $previousRoot) -ne $expectedParent -or
        (Split-Path -Leaf $previousRoot) -notmatch '^\d+\.\d+\.\d+\+\d+$') {
        throw "The existing WorkBuddy marketplace is not a version installed by this script: $($previous.root)"
    }
}

New-Item -ItemType Directory -Path $marketplace -Force | Out-Null
foreach ($folder in '.agents', 'plugins') {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $folder) -Destination $marketplace -Recurse -Force
}

$launcherName = 'Launch-WorkBuddy.exe'
$launcher = Join-Path $marketplace $launcherName
$shortcutPaths = [ordered]@{
    Desktop = (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'WorkBuddy - Control.lnk')
    StartMenu = (Join-Path ([Environment]::GetFolderPath('Programs')) 'WorkBuddy - Control.lnk')
}
$shortcutBackups = @{}
$shell = New-Object -ComObject WScript.Shell

function Update-WorkBuddyShortcuts {
    $protocol = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('workbuddy\shell\open\command')
    if (!$protocol) { throw 'Windows has not registered the WorkBuddy protocol.' }
    try {
        $command = $protocol.GetValue('')
    } finally {
        $protocol.Dispose()
    }
    if ($command -notmatch '^"([^"]+)"(?:\s|$)') {
        throw 'WorkBuddy is not registered with a directly executable Windows path.'
    }
    $executable = $Matches[1]
    if (![IO.Path]::IsPathRooted($executable) -or [IO.Path]::GetFileName($executable) -ne 'WorkBuddy.exe' -or !(Test-Path -LiteralPath $executable -PathType Leaf)) { throw 'Registered WorkBuddy executable is missing.' }

    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $managedTarget = '^' + [regex]::Escape((Split-Path -Parent $marketplace)) +
        '\\\d+\.\d+\.\d+\+\d+\\Launch-WorkBuddy\.exe$'
    $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) {
        $compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
    }
    if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework compiler is unavailable.' }
    $stage = Join-Path $marketplace ('launcher-' + [guid]::NewGuid().ToString('N') + '.exe')
    & $compiler /nologo /target:winexe /optimize+ /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll "/out:$stage" (Join-Path $PSScriptRoot 'Launch-WorkBuddy.cs')
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $stage -PathType Leaf)) {
        throw 'Could not build the WorkBuddy GUI launcher.'
    }
    Move-Item -LiteralPath $stage -Destination $launcher -Force
    $updated = 0
    foreach ($path in $shortcutPaths.Values) {
        $exists = Test-Path -LiteralPath $path -PathType Leaf
        $link = $shell.CreateShortcut($path)
        if ($exists -and ($link.TargetPath -notmatch $managedTarget)) {
            throw "A different shortcut already exists at $path."
        }

        $shortcutBackups[$path] = if ($exists) { [IO.File]::ReadAllBytes($path) } else { $null }
        $link.IconLocation = "$executable,0"
        $link.WorkingDirectory = Split-Path -Parent $executable
        $link.Description = 'Start WorkBuddy with the local Codex control bridge'
        $link.TargetPath = $launcher
        $link.Arguments = '"' + $executable + '" "' + $node + '"'
        $link.WindowStyle = 1
        $link.Save()
        $saved = $shell.CreateShortcut($path)
        if ($saved.TargetPath -ne $launcher -or $saved.Arguments -ne $link.Arguments) {
            throw "Could not verify managed shortcut at $path."
        }
        $updated++
    }
    if (!$updated) { throw 'No eligible WorkBuddy Desktop or Start menu shortcut was found.' }
    Write-Output "Managed $updated WorkBuddy shortcut(s)."
}

function Test-InstalledPlugin {
    $status = & $codex plugin list --marketplace $marketName --json
    if ($LASTEXITCODE -ne 0) { throw 'Codex could not verify the installed plugin.' }
    $entry = ($status | ConvertFrom-Json).installed | Where-Object {
        $_.pluginId -eq $pluginId -and $_.version -eq $version -and $_.enabled
    } | Select-Object -First 1
    if (!$entry) { return $false }

    # Codex can keep the enabled cache mounted while another chat uses it.
    # When the bytes already match, there is no reason to rewrite that cache.
    $source = Join-Path $PSScriptRoot 'plugins\codex-workbuddy-control'
    $cached = Join-Path $env:USERPROFILE ".codex\plugins\cache\$marketName\codex-workbuddy-control\$version"
    foreach ($file in Get-ChildItem -LiteralPath $source -Force -Recurse -File) {
        $relative = $file.FullName.Substring($source.Length + 1)
        $installed = Join-Path $cached $relative
        if (!(Test-Path -LiteralPath $installed -PathType Leaf) -or
            (Get-FileHash -LiteralPath $installed).Hash -ne (Get-FileHash -LiteralPath $file.FullName).Hash) {
            return $false
        }
    }
    return $true
}

$removed = $false
$added = $false
try {
    if ($replace) {
        & $codex plugin marketplace remove $marketName --json
        if ($LASTEXITCODE -ne 0) { throw 'Codex could not replace the previous marketplace.' }
        $removed = $true
    }
    if (!$previous -or $replace) {
        & $codex plugin marketplace add $marketplace --json
        if ($LASTEXITCODE -ne 0) { throw 'Codex could not register the WorkBuddy Tools marketplace.' }
        $added = $true
    }
    if (!(Test-InstalledPlugin)) {
        & $codex plugin add $pluginId --json
        if ($LASTEXITCODE -ne 0) { throw 'Codex could not install the WorkBuddy Control plugin.' }
    }
    if (!(Test-InstalledPlugin)) { throw "Codex did not report the verified WorkBuddy Control $version enabled." }
    if ($ManageShortcuts) { Update-WorkBuddyShortcuts }
} catch {
    foreach ($path in $shortcutBackups.Keys) {
        try {
            if ($null -ne $shortcutBackups[$path]) {
                [IO.File]::WriteAllBytes($path, $shortcutBackups[$path])
            } elseif (Test-Path -LiteralPath $path -PathType Leaf) {
                $created = $shell.CreateShortcut($path)
                if ($created.TargetPath -eq $launcher) {
                    Remove-Item -LiteralPath $path
                }
            }
        } catch { Write-Warning "Could not restore shortcut at $path." }
    }
    if ($added) { & $codex plugin marketplace remove $marketName --json }
    if ($removed) {
        & $codex plugin marketplace add $previousRoot --json
        if ($LASTEXITCODE -eq 0) { & $codex plugin add $pluginId --json }
        if ($LASTEXITCODE -ne 0) { Write-Warning 'The previous WorkBuddy marketplace could not be fully restored.' }
    }
    throw
}
