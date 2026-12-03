@echo off
cd /d "%~dp0"
echo Khoi dong Backend & SQLite Database CCN Hoa Nhon...
if not defined ADMIN_KEY (
    echo Vui long dat bien moi truong ADMIN_KEY truoc khi khoi dong backend.
    pause
    exit /b 1
)
node tgt.js
pause
