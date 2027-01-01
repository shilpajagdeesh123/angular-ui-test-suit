@echo off
setlocal EnableExtensions DisableDelayedExpansion

rem ===========================================================
rem Angular Dashboard Regression - Windows 11 / Node.js 22 / Edge
rem Place this batch file in the same folder as package.json.
rem Edit defaults below if needed. Existing environment variables
rem are respected. Run normally for fresh authentication, or pass
rem reuse to reuse a previously successful application session.
rem ===========================================================

if not defined TEST_ENV set "TEST_ENV=qa"
set "TEST_ROLE=application"
if not defined DASHBOARD_FROM_DATE set "DASHBOARD_FROM_DATE=01/01/2017"
if not defined DASHBOARD_TO_DATE set "DASHBOARD_TO_DATE=12/31/2017"
if not defined DASHBOARD_PAUSE_MS set "DASHBOARD_PAUSE_MS=10000"
if not defined DASHBOARD_CAPTURE_SCREENSHOT set "DASHBOARD_CAPTURE_SCREENSHOT=1"
if not defined DASHBOARD_SCREENSHOT_FULL_PAGE set "DASHBOARD_SCREENSHOT_FULL_PAGE=1"
if not defined DASHBOARD_REFRESH_MODE set "DASHBOARD_REFRESH_MODE=clear"
if not defined USE_SESSION_STORAGE set "USE_SESSION_STORAGE=0"
set "DASHBOARD_PERSISTENT_EDGE=1"
if not defined RUN_DASHBOARD_END_PAUSE set "RUN_DASHBOARD_END_PAUSE=1"

rem Work from the project root even when double-clicked in Explorer.
pushd "%~dp0" || goto folder_failed

echo ===========================================================
echo Angular Dashboard Regression - Microsoft Edge
echo ===========================================================
echo Environment : %TEST_ENV%
echo Role        : %TEST_ROLE%
echo Start date  : %DASHBOARD_FROM_DATE%
echo End date    : %DASHBOARD_TO_DATE%
echo Pause ms    : %DASHBOARD_PAUSE_MS%
echo Screenshots : %DASHBOARD_CAPTURE_SCREENSHOT%
echo Refresh mode: %DASHBOARD_REFRESH_MODE%
echo.

rem [1] Verify prerequisites. Do not install or download browsers.
echo [1/4] Checking prerequisites...
if not exist "package.json" goto wrong_folder
if not exist "auth.cjs" goto wrong_folder
if not exist "playwright.config.ts" goto wrong_folder
if not exist "config\environments.json" goto wrong_folder
if not exist "tests\dashboard.spec.ts" goto wrong_folder
if not exist "tests\fixture.ts" goto wrong_folder
where node.exe >nul 2>&1
if errorlevel 1 goto node_missing
node -e "process.exit(process.versions.node.split('.')[0] === '22' ? 0 : 1)"
if errorlevel 1 goto node_wrong_version
node --version
where npm.cmd >nul 2>&1
if errorlevel 1 goto npm_missing
if not exist "node_modules\.bin\playwright.cmd" goto playwright_missing
call "node_modules\.bin\playwright.cmd" --version
if errorlevel 1 goto playwright_missing

rem [2] Authenticate using the existing script. User completes Edge
rem profile sign-in and CIDP/MFA interactively when prompted.
echo.
echo [2/4] Authentication setup...
if /I "%~1"=="reuse" goto reuse_auth
call npm run auth
if errorlevel 1 goto auth_failed
goto verify_auth

:reuse_auth
echo Reusing existing application authentication for %TEST_ENV%.
echo If the session is expired, rerun without the reuse argument.

:verify_auth
if not exist ".auth\%TEST_ENV%.json" goto auth_missing
if "%USE_SESSION_STORAGE%"=="1" if not exist ".auth\%TEST_ENV%.session.json" goto auth_missing
if not defined LOCALAPPDATA goto profile_missing
if not exist "%LOCALAPPDATA%\AngularRegressionEdge\%TEST_ENV%\application\" goto profile_missing

rem [3] Run the three dashboard cases using the installed local CLI.
rem Capture the actual Playwright exit code before running the report.
echo.
echo [3/4] Running dashboard tests TC003, TC004 and TC005...
call "node_modules\.bin\playwright.cmd" test dashboard.spec.ts --headed --workers=1
set "RUN_EXIT=%ERRORLEVEL%"
echo.
if "%RUN_EXIT%"=="0" echo Dashboard tests completed successfully.
if not "%RUN_EXIT%"=="0" echo Dashboard tests reported failures. Exit code: %RUN_EXIT%

rem [4] Display the report even when test cases fail. The separate
rem report-server window remains open until the user stops it.
echo.
echo [4/4] Opening the latest available HTML report...
if not exist "playwright-report\index.html" goto report_missing
start "Playwright HTML Report" /D "%CD%" "%ComSpec%" /k node_modules\.bin\playwright.cmd show-report
if errorlevel 1 echo Could not start the report server. Run npx playwright show-report manually.
echo.
echo Report: playwright-report\index.html
echo Screenshot evidence: test-results\
echo Close the separate report-server window when finished.
goto finish

:report_missing
echo No HTML report was found in playwright-report. Review the test output above.
if "%RUN_EXIT%"=="0" set "RUN_EXIT=1"
goto finish

:wrong_folder
echo ERROR: Place this file in the Playwright project root with the updated auth and dashboard files.
goto failed
:node_missing
echo ERROR: Node.js is not on PATH. Install the approved Node.js 22.x version.
goto failed
:node_wrong_version
echo ERROR: This project requires Node.js 22.x. Found:
node --version
goto failed
:npm_missing
echo ERROR: npm.cmd is not on PATH.
goto failed
:playwright_missing
echo ERROR: Local Playwright is not installed or cannot run.
echo Run npm install once using your approved npm registry, then retry.
echo Do not run playwright install because this project uses installed Edge.
goto failed
:auth_failed
echo ERROR: Authentication failed. No dashboard tests were started.
goto failed
:auth_missing
echo ERROR: The required authentication state is missing. Run this batch file without reuse.
goto failed
:profile_missing
echo ERROR: The dedicated Edge test profile is missing. Run authentication again.
goto failed
:failed
set "RUN_EXIT=1"
goto finish

:folder_failed
echo ERROR: Could not open the project folder.
if "%RUN_DASHBOARD_END_PAUSE%"=="1" pause
exit /b 1

:finish
echo.
if "%RUN_DASHBOARD_END_PAUSE%"=="1" pause
popd
exit /b %RUN_EXIT%
