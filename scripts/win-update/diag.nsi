Unicode true
OutFile "${OUT}"
RequestExecutionLevel user
SilentInstall silent
!addplugindir /x86-unicode "${PLUGINS}"
!include LogicLib.nsh
!include "${STDUTILS}"
Section
  !if ${MODE} == asuser-lnk
    ${StdUtils.ExecShellAsUser} $0 "$SMPROGRAMS\EnsoCode.lnk" "open" "--updated"
  !else if ${MODE} == asuser-exe
    ${StdUtils.ExecShellAsUser} $0 "$LOCALAPPDATA\Programs\enso-code\EnsoCode.exe" "open" "--updated"
  !else if ${MODE} == shell-lnk
    ExecShell "open" "$SMPROGRAMS\EnsoCode.lnk" "--updated"
  !else if ${MODE} == shell-exe
    ExecShell "open" "$LOCALAPPDATA\Programs\enso-code\EnsoCode.exe" "--updated"
  !else
    Exec '"$LOCALAPPDATA\Programs\enso-code\EnsoCode.exe" --updated'
  !endif
SectionEnd
