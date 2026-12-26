Unicode true
OutFile "diag.exe"
RequestExecutionLevel user
SilentInstall silent
!addplugindir /x86-unicode "${PLUGINS}"
!include LogicLib.nsh
Var log
Var last
!macro T LABEL
  Push $R9
  Push $R8
  System::Call 'kernel32::GetTickCount() i .R9'
  IntOp $R8 $R9 - $last
  FileWrite $log "${LABEL}: $R8 ms$\r$\n"
  System::Call 'kernel32::GetTickCount() i .R9'
  StrCpy $last $R9
  Pop $R8
  Pop $R9
!macroend
Section
  FileOpen $log "$EXEDIR\diag.txt" w
  System::Call 'kernel32::GetTickCount() i .r0'
  StrCpy $last $0
  InitPluginsDir
  !insertmacro T "InitPluginsDir"
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -C "exit 0"`
  Pop $0
  !insertmacro T "powershell exit 0"
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
  !insertmacro T "WM_SETTINGCHANGE broadcast"
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
  !insertmacro T "WM_SETTINGCHANGE broadcast again"
  System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
  !insertmacro T "SHChangeNotify"
  File /oname=$PLUGINSDIR\app.7z "${ARCHIVE}"
  !insertmacro T "File app.7z"
  CreateDirectory "$PLUGINSDIR\7z-out"
  SetOutPath "$PLUGINSDIR\7z-out"
  Nsis7z::Extract "$PLUGINSDIR\app.7z"
  !insertmacro T "Nsis7z::Extract"
  SetOutPath "$EXEDIR"
  CreateDirectory "$LOCALAPPDATA\Programs\diag-copy"
  CopyFiles /SILENT "$PLUGINSDIR\7z-out\*" "$LOCALAPPDATA\Programs\diag-copy"
  !insertmacro T "CopyFiles"
  ClearErrors
  Rename "$PLUGINSDIR\7z-out" "$LOCALAPPDATA\Programs\diag-move"
  IfErrors 0 +2
  FileWrite $log "rename failed$\r$\n"
  !insertmacro T "Rename dir"
  nsExec::Exec '"${SEVENZIP}" x -y "-o$LOCALAPPDATA\Programs\diag-7za" "$PLUGINSDIR\app.7z"'
  Pop $0
  FileWrite $log "7za exit $0$\r$\n"
  !insertmacro T "7za.exe x"
  RMDir /r "$LOCALAPPDATA\Programs\diag-copy"
  !insertmacro T "RMDir copy"
  StdUtils::ExecShellAsUser /NOUNLOAD "$SYSDIR\whoami.exe" "" "open"
  Pop $0
  FileWrite $log "ExecShellAsUser whoami: $0$\r$\n"
  !insertmacro T "ExecShellAsUser whoami"
  StdUtils::ExecShellAsUser /NOUNLOAD "$SMPROGRAMS\EnsoCode.lnk" "--updated" "open"
  Pop $0
  FileWrite $log "ExecShellAsUser lnk: $0$\r$\n"
  !insertmacro T "ExecShellAsUser EnsoCode.lnk"
  FileClose $log
SectionEnd
