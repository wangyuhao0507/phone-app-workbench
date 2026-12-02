@echo off
rem Build IconDump.java -> wbicons.dex and push it to the phone.
rem
rem Everything here is ASCII on purpose: cmd.exe parses .bat files in the OEM
rem codepage (936 on this machine), so any UTF-8 Chinese inside a .bat gets
rem mangled into broken commands. Paths are derived from %~dp0 instead.
rem
rem deps: E:\AI\jdk-21 (javac) + Android SDK build-tools 35.0.0 (d8)
setlocal
set DIR=%~dp0
set OUT=%DIR%build
set JAVA_HOME=E:\AI\jdk-21
set D8=E:\AI\AndroidSdk\build-tools\35.0.0\d8.bat
set ANDROID_JAR=E:\AI\AndroidSdk\platforms\android-35\android.jar
rem vendor dir: <repo>\exe\vendor ; this script lives in <repo>\exe\tools\icondex
set ADB=%DIR%..\..\vendor\adb\adb.exe
set SERIAL=%~1
if "%SERIAL%"=="" set SERIAL=192.168.1.10:5555

if exist "%OUT%" rmdir /s /q "%OUT%"
mkdir "%OUT%\classes"

echo [1/3] javac
"%JAVA_HOME%\bin\javac.exe" -source 8 -target 8 -Xlint:-options -encoding UTF-8 -bootclasspath "%ANDROID_JAR%" -d "%OUT%\classes" "%DIR%IconDump.java"
if errorlevel 1 goto fail

echo [2/3] d8
call "%D8%" --min-api 26 --output "%OUT%" "%OUT%\classes\IconDump.class"
if errorlevel 1 goto fail
if exist "%OUT%\classes.dex" move /y "%OUT%\classes.dex" "%OUT%\wbicons.dex" >nul

echo [3/3] push
set ANDROID_ADB_SERVER_PORT=5038
"%ADB%" -s "%SERIAL%" shell "rm -rf /data/local/tmp/wbicons; mkdir -p /data/local/tmp/wbicons"
"%ADB%" -s "%SERIAL%" push "%OUT%\wbicons.dex" /data/local/tmp/wbicons.dex

echo OK %OUT%\wbicons.dex
goto :eof

:fail
echo FAILED
exit /b 1
