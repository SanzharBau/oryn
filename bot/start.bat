@echo off
chcp 65001 >nul
set /p TELEGRAM_BOT_TOKEN=Вставьте токен из BotFather и нажмите Enter: 
node "%~dp0telegram-bot.js"
pause
