# One-step Windows installer for omsync (no git or Python pre-install required).
# Installs uv if missing, installs omsync from the latest GitHub Release wheels,
# initializes the ledger, and creates Desktop + Start Menu shortcuts.
$ErrorActionPreference = "Stop"

$Repo = "spinningyoyo/omsync"
$NurseryRepo = "spinningyoyo/omsync-nursery"
$ApiUrl = "https://api.github.com/repos/$Repo/releases/latest"

function Say($msg) {
    Write-Host "`n==> $msg" -ForegroundColor Cyan
}

$env:Path = "$env:USERPROFILE\.local\bin;$env:USERPROFILE\.cargo\bin;$env:Path"

if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Say "Installing uv (Python package manager)"
    irm https://astral.sh/uv/install.ps1 | iex
    $env:Path = "$env:USERPROFILE\.local\bin;$env:USERPROFILE\.cargo\bin;$env:Path"
}

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("omsync-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TmpDir | Out-Null

try {
    Say "Checking latest omsync release"
    $OmsyncWhlUrl = ""
    $NurseryWhlUrl = ""
    $SumsUrl = ""

    try {
        $Release = Invoke-RestMethod -Uri $ApiUrl -Headers @{ Accept = "application/vnd.github+json" }
        foreach ($asset in $Release.assets) {
            if ($asset.name -like "omsync-*.whl") { $OmsyncWhlUrl = $asset.browser_download_url }
            elseif ($asset.name -like "omsync_nursery-*.whl") { $NurseryWhlUrl = $asset.browser_download_url }
            elseif ($asset.name -eq "sha256sums.txt") { $SumsUrl = $asset.browser_download_url }
        }
    } catch {
        # Fall back to archive install if release is unavailable.
    }

    Say "Installing omsync"
    if ($OmsyncWhlUrl -and $NurseryWhlUrl) {
        $OmsyncWhl = Join-Path $TmpDir ([System.IO.Path]::GetFileName($OmsyncWhlUrl))
        $NurseryWhl = Join-Path $TmpDir ([System.IO.Path]::GetFileName($NurseryWhlUrl))
        Invoke-WebRequest -Uri $OmsyncWhlUrl -OutFile $OmsyncWhl
        Invoke-WebRequest -Uri $NurseryWhlUrl -OutFile $NurseryWhl

        if ($SumsUrl) {
            $SumsFile = Join-Path $TmpDir "sha256sums.txt"
            Invoke-WebRequest -Uri $SumsUrl -OutFile $SumsFile
            $Expected = @{}
            foreach ($line in Get-Content $SumsFile) {
                $parts = $line.Trim() -split "\s+"
                if ($parts.Length -ge 2) { $Expected[[System.IO.Path]::GetFileName($parts[1])] = $parts[0].ToLower() }
            }
            foreach ($whl in @($OmsyncWhl, $NurseryWhl)) {
                $name = [System.IO.Path]::GetFileName($whl)
                if ($Expected.ContainsKey($name)) {
                    $actual = (Get-FileHash -Path $whl -Algorithm SHA256).Hash.ToLower()
                    if ($actual -ne $Expected[$name]) {
                        throw "Checksum mismatch for $name; installation aborted."
                    }
                }
            }
        }

        uv tool install --python 3.12 --force --with $NurseryWhl $OmsyncWhl
    } else {
        uv tool install --python 3.12 --force `
            --with "omsync-nursery @ https://github.com/$NurseryRepo/archive/refs/heads/release.tar.gz" `
            "https://github.com/$Repo/archive/refs/heads/main.tar.gz"
    }

    $OmsyncBin = (Get-Command omsync -ErrorAction SilentlyContinue).Source
    if (-not $OmsyncBin) {
        $OmsyncBin = Join-Path $env:USERPROFILE ".local\bin\omsync.exe"
    }

    Say "Preparing your ledger"
    & $OmsyncBin db upgrade

    Say "Creating Start Menu and Desktop shortcuts"
    $WshShell = New-Object -ComObject WScript.Shell
    $StartMenu = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\omsync"
    New-Item -ItemType Directory -Path $StartMenu -Force | Out-Null

    foreach ($dir in @($StartMenu, [Environment]::GetFolderPath("Desktop"))) {
        $launch = $WshShell.CreateShortcut((Join-Path $dir "omsync.lnk"))
        $launch.TargetPath = $OmsyncBin
        $launch.Arguments = "serve --open"
        $launch.Description = "Start omsync personal finance tracker"
        $launch.Save()
    }

    $updater = $WshShell.CreateShortcut((Join-Path $StartMenu "Update omsync.lnk"))
    $updater.TargetPath = "powershell.exe"
    $updater.Arguments = "-NoExit -Command `"& '$OmsyncBin' update`""
    $updater.Description = "Update omsync to the latest release"
    $updater.Save()

    Say "omsync is installed!"
    Write-Host "Double-click omsync on your Desktop (or run 'omsync serve --open') to start."
    Write-Host "To update later, quit omsync and run 'Update omsync' from the Start Menu."
} finally {
    Remove-Item -Recurse -Force $TmpDir -ErrorAction SilentlyContinue
}
