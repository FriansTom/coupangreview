param(
  [Parameter(Mandatory = $true)]
  [string]$Token,
  [string]$RepoUrl = "https://github.com/FriansTom/coupangreview.git"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $env:TEMP "coupangreview-push"

Write-Host "1/6 克隆目标仓库..."
if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
git clone --quiet $RepoUrl $work
if ($LASTEXITCODE -ne 0) { throw "clone 失败" }

Write-Host "2/6 复制插件源码..."
Copy-Item -LiteralPath (Join-Path $root "manifest.json") -Destination $work -Force
Copy-Item -LiteralPath (Join-Path $root "package.json") -Destination $work -Force
Copy-Item -LiteralPath (Join-Path $root "README_GITHUB.md") -Destination (Join-Path $work "README.md") -Force
foreach ($dir in @("src", "icons", "test", "scripts", "docs")) {
  $src = Join-Path $root $dir
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination $work -Recurse -Force
  }
}

Write-Host "3/6 移除仓库里的旧版独立文件..."
foreach ($old in @("content.js", "popup.js", "popup.html")) {
  $p = Join-Path $work $old
  if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
}

Write-Host "4/6 检查关键文件..."
foreach ($must in @("manifest.json", "README.md", "src/background.js", "src/core/parser.js", "docs/detail-0.9.1.png", "docs/inline-sku-0.9.1.png")) {
  if (-not (Test-Path -LiteralPath (Join-Path $work $must))) { throw "缺少文件: $must" }
}

Write-Host "5/6 提交..."
Push-Location $work
git add -A
git -c user.name="SmileFzr" -c user.email="smilefzr@users.noreply.github.com" commit -q -m "Coupang Lens 0.9.1: 选品助手 + 分 SKU 拆分 + 效果截图与说明文档"
if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 1) { throw "commit 失败" }
Pop-Location

Write-Host "6/6 推送..."
$authUrl = $RepoUrl -replace "^https://", ("https://x-access-token:" + $Token + "@")
git -C $work push --quiet $authUrl HEAD:main
if ($LASTEXITCODE -ne 0) { throw "push 失败：请检查 Token 是否具备 repo 写权限" }

Write-Host "完成：https://github.com/FriansTom/coupangreview"
