@echo off
chcp 65001 > nul
title AI 팀방 - Claude 연결 프로그램
cd /d "%~dp0"
if not exist .env (
  echo [설정 필요] .env 파일이 없어요. .env.example 을 복사해서 .env 로 이름을 바꾸고 값을 채워 주세요.
  pause
  exit /b 1
)
if not exist node_modules (
  echo 처음 한 번만 필요한 파일을 설치하고 있어요...
  call npm install
)
node --env-file=.env claude-bridge.mjs
pause
