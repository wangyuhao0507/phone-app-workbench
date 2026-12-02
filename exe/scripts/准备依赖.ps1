# 准备第三方依赖（vendor/，不进仓库）
#
# 用途：exe 是绿色包，adb / scrcpy-server / wbicons.dex 三个必须自带。
# 从本机已有的位置拷进来，不联网。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\准备依赖.ps1
#
# 来源优先级：
#   adb            $env:ANDROID_HOME\platform-tools\adb.exe，回落 .tools 里的 platform-tools
#   scrcpy-server  .tools\scrcpy-win64-v5.0.1\scrcpy-server
#   wbicons.dex    tools\icondex\build\wbicons.dex（先跑 tools\icondex\build.bat）

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$vendor = Join-Path $root 'vendor'
$adbDir = Join-Path $vendor 'adb'
New-Item -ItemType Directory -Force $vendor | Out-Null
New-Item -ItemType Directory -Force $adbDir | Out-Null

function Copy-One($from, $to, $what) {
    if (-not (Test-Path $from)) { Write-Host "MISS $what :: $from"; return $false }
    Copy-Item $from $to -Force
    Write-Host ("ok   {0} <- {1} ({2:N0} B)" -f $what, $from, (Get-Item $to).Length)
    return $true
}

# --- adb ---
$adbOk = $false
if ($env:ANDROID_HOME) {
    $p = Join-Path $env:ANDROID_HOME 'platform-tools'
    $adbOk = Copy-One (Join-Path $p 'adb.exe') (Join-Path $adbDir 'adb.exe') 'adb.exe'
    foreach ($dll in 'AdbWinApi.dll', 'AdbWinUsbApi.dll') {
        Copy-One (Join-Path $p $dll) (Join-Path $adbDir $dll) $dll | Out-Null
    }
}
if (-not $adbOk) {
    $p = Join-Path $root '..\.tools\platform-tools'
    Copy-One (Join-Path $p 'adb.exe') (Join-Path $adbDir 'adb.exe') 'adb.exe' | Out-Null
}

# --- scrcpy-server ---
$serverOk = Copy-One (Join-Path $root '..\.tools\scrcpy-win64-v5.0.1\scrcpy-server') `
    (Join-Path $vendor 'scrcpy-server') 'scrcpy-server'

# --- wbicons.dex（取 App 图标与应用名，app_process + PackageManager） ---
# 图标不再自己解析 APK，改由手机上的 IconDump 用系统 API 出图；
# 这个 dex 由 tools\icondex\build.bat 编出来，这里只是拷进 vendor。
$dexOk = Copy-One (Join-Path $root 'tools\icondex\build\wbicons.dex') `
    (Join-Path $vendor 'wbicons.dex') 'wbicons.dex'

# --- 手机端 APK（首次连接时 exe 会自动装到手机上） ---
# 从仓库里刚构建出来的 debug 包拷进来；没有就算了（老用户手上有 APK 也能用）。
$apkCandidates = @(
    (Join-Path $root '..\apk\WorkbenchApp\app\build\outputs\apk\debug\app-debug.apk'),
    (Join-Path $root '..\dist-deliver\手机工作台.apk')
)
$apkOk = $false
foreach ($src in $apkCandidates) {
    if (Test-Path $src) {
        $apkOk = Copy-One $src (Join-Path $vendor '手机工作台.apk') '手机工作台.apk'
        if ($apkOk) { break }
    }
}

if (-not $serverOk) {
    Write-Host ''
    Write-Host 'WARN scrcpy-server 缺失：投屏会连不上。把 scrcpy v5.0.1 解压到 .tools\scrcpy-win64-v5.0.1\' -ForegroundColor Yellow
}
if (-not $apkOk) {
    Write-Host ''
    Write-Host 'WARN 手机工作台.apk 缺失：首次连接不会自动装手机端，得手动 adb install。先构建 APK 再跑本脚本。' -ForegroundColor Yellow
}

Write-Host ''
Get-ChildItem -Recurse -File $vendor | ForEach-Object {
    "{0,-18} {1,10:N0} B" -f $_.Name, $_.Length
}
