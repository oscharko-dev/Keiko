@echo off
setlocal
pushd "%~dp0..\..\.." || exit /b 1
node scripts\testing\windows-run-choice\entry.mjs %*
set "kitCode=%errorlevel%"
popd
exit /b %kitCode%
