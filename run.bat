@echo off
rem Start the zhuyin drop game on Windows: double-click run.bat, or run it in a command prompt (or: py server.py).
rem Then open http://localhost:8766/ in a browser (the default port).
rem Same options as server.py, for example:  run.bat --port 9000
rem Needs Python 3.8 or newer. Uses the "py" launcher when it is installed, otherwise "python".
setlocal
cd /d "%~dp0"
set "PY=python"
where py >nul 2>nul && set "PY=py -3"
%PY% server.py %*
if errorlevel 1 (
  echo.
  echo The game server stopped with an error, see the message above.
  echo If Python is missing, install Python 3 from https://www.python.org/downloads/
  pause
)
endlocal
