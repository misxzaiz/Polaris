@echo off
cd /d "%~dp0"
set "JAVA_HOME=D:\Android\jdk-21\jdk-21.0.13+9"
call gradlew.bat assembleRelease --no-daemon -q
