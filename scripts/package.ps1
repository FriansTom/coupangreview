$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
# Single source of truth: the version always comes from manifest.json.
$version = (Get-Content -LiteralPath (Join-Path $root "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json).version
$distRoot = Join-Path $root "dist"
$stage = Join-Path $distRoot "coupang-lens-$version"
$zip = Join-Path $distRoot "coupang-lens-$version.zip"

if (-not (Test-Path -LiteralPath $root)) { throw "Project root not found: $root" }
if (-not (Test-Path -LiteralPath (Join-Path $root "manifest.json"))) { throw "manifest.json missing" }

# --- live install guard -----------------------------------------------------
# The browser loads an unpacked extension from a fixed absolute path, and the
# extension ID is derived from that path. If the folder disappears (e.g. because
# a build script wiped "dist"), Edge shows "files were removed or moved" and the
# extension is greyed out until the exact same path exists again.
# So: never delete $distRoot, and never rebuild the folder that is live.
$livePathFile = Join-Path $PSScriptRoot "live-path.txt"
$livePath = ""
if (Test-Path -LiteralPath $livePathFile) {
  $rel = (Get-Content -LiteralPath $livePathFile -Raw).Trim()
  if ($rel) { $livePath = [System.IO.Path]::GetFullPath((Join-Path $root $rel)) }
}

if (-not (Test-Path -LiteralPath $distRoot)) {
  New-Item -ItemType Directory -Path $distRoot | Out-Null
}

if ($livePath -and ($stage -eq $livePath)) {
  throw "Refusing to delete '$stage': it is the folder the browser loads the extension from (scripts/live-path.txt). Bump version in manifest.json, then run scripts/install.ps1 to copy the new build into the live folder."
}

if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }

New-Item -ItemType Directory -Path $stage | Out-Null
Copy-Item -LiteralPath (Join-Path $root "manifest.json") -Destination $stage
Copy-Item -LiteralPath (Join-Path $root "README.md") -Destination $stage
Copy-Item -LiteralPath (Join-Path $root "src") -Destination $stage -Recurse
Copy-Item -LiteralPath (Join-Path $root "icons") -Destination $stage -Recurse
if (Test-Path -LiteralPath (Join-Path $root "docs")) {
  Copy-Item -LiteralPath (Join-Path $root "docs") -Destination $stage -Recurse
}

# Build the zip with "/" separators; Chrome's unpacker rejects "\" entries and
# Compress-Archive on Windows PowerShell emits them.
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$archive = [System.IO.Compression.ZipFile]::Open($zip, [System.IO.Compression.ZipArchiveMode]::Create)
try {
  $stageRoot = (Resolve-Path -LiteralPath $stage).Path.TrimEnd('\') + '\'
  Get-ChildItem -LiteralPath $stage -Recurse -File | ForEach-Object {
    $relative = $_.FullName.Substring($stageRoot.Length).Replace('\', '/')
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
      $archive, $_.FullName, $relative, [System.IO.Compression.CompressionLevel]::Optimal
    ) | Out-Null
  }
} finally {
  $archive.Dispose()
}

Write-Host "PACKAGED $zip"
Write-Host "STAGE    $stage"
if ($livePath) { Write-Host "LIVE     $livePath (untouched; run scripts/install.ps1 to update it)" }
