!macro ensoUserPath OP
  System::Call 'Kernel32::SetEnvironmentVariable(t "ENSO_BIN", t "$INSTDIR\resources\bin")'
  Push $0
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); $$d=$$env:ENSO_BIN; $$p=@(([string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)).Split(';') | Where-Object { $$_ -and $$_ -ne $$d }); if ('${OP}' -eq 'add') { $$p += $$d }; $$k.SetValue('Path', ($$p -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)"`
  Pop $0
  Pop $0
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
!macroend

!macro customInstall
  Push $0
  Push $1
  System::Call 'kernel32::GetUserDefaultUILanguage() i .r0'
  IntOp $0 $0 & 0x3FF
  StrCpy $1 "Open with EnsoCode"
  IntCmp $0 4 0 +2 +2
  StrCpy $1 "用 EnsoCode 打开"
  WriteRegStr SHCTX "Software\Classes\Directory\shell\EnsoCode" "" "$1"
  WriteRegStr SHCTX "Software\Classes\Directory\shell\EnsoCode" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr SHCTX "Software\Classes\Directory\shell\EnsoCode\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--open-folder=%V"'
  WriteRegStr SHCTX "Software\Classes\Directory\Background\shell\EnsoCode" "" "$1"
  WriteRegStr SHCTX "Software\Classes\Directory\Background\shell\EnsoCode" "Icon" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}",0'
  WriteRegStr SHCTX "Software\Classes\Directory\Background\shell\EnsoCode\command" "" '"$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--open-folder=%V"'
  Pop $1
  Pop $0
  !insertmacro ensoUserPath add
!macroend

!macro customUnInstall
  # 卸载 EnsoCode 时带走锁屏服务（弹一次 UAC）；更新时不动它，别的用户或别处的 EnsoCode 装的也不动
  ${ifNot} ${isUpdated}
    Push $0
    ReadRegStr $0 HKLM "SOFTWARE\EnsoCodeLockScreen" "Client"
    ${if} $0 == "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ensoRemoveLockService:
      ExecWait '"$INSTDIR\resources\win-lock-service\enso-lock-screen.exe" setup-uninstall' $0
      ${if} $0 != 0
        # 不能把一个 SYSTEM 服务丢在那里：要么重试，要么先不卸载 EnsoCode
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "EnsoCode 的锁屏服务还没有卸载。请在 Windows 弹窗里点「是」再试；取消则暂不卸载 EnsoCode。$\r$\n$\r$\nThe EnsoCode lock screen service is still installed. Retry and choose Yes in the Windows prompt, or cancel to keep EnsoCode." IDRETRY ensoRemoveLockService
        SetErrorLevel 1
        Quit
      ${endIf}
    ${endIf}
    Pop $0
  ${endIf}
  DeleteRegKey SHCTX "Software\Classes\Directory\shell\EnsoCode"
  DeleteRegKey SHCTX "Software\Classes\Directory\Background\shell\EnsoCode"
  !insertmacro ensoUserPath remove
!macroend
