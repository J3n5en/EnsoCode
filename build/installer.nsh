!include "getProcessInfo.nsh"
Var pid

# 安装目录里还有没有程序在跑，结果 1 / 0；查不了也算 1。
# 模板自带的检查要启动 3 次 PowerShell，安装和卸载旧版各一轮，每次更新要多等好几秒
!macro ensoFindRunning RESULT
  !define /redef ENSO_FIND ensoFind${__COUNTER__}
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  Push $R7
  StrCpy $R7 1
  StrLen $R6 "$INSTDIR\"
  System::Call 'kernel32::GetCurrentProcessId() i .R5'
  System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p .R1'
  StrCmp $R1 -1 ${ENSO_FIND}Done
  # PROCESSENTRY32W 在 32 位下 556 字节，第三个字段是进程号
  System::Call '*(i 556, &i552) p .R2'
  System::Call 'kernel32::Process32FirstW(p R1, p R2) i .R3'
  StrCmp $R3 0 ${ENSO_FIND}Free
  ${ENSO_FIND}Loop:
    System::Call '*$R2(i, i, i .R3)'
    StrCmp $R3 $R5 ${ENSO_FIND}Next
    System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i R3) p .R3'
    StrCmp $R3 0 ${ENSO_FIND}Next
    StrCpy $R4 ""
    System::Call 'kernel32::QueryFullProcessImageNameW(p R3, i 0, w .R4, *i ${NSIS_MAX_STRLEN})'
    System::Call 'kernel32::CloseHandle(p R3)'
    StrCpy $R4 $R4 $R6
    StrCmp $R4 "$INSTDIR\" ${ENSO_FIND}Free
  ${ENSO_FIND}Next:
    System::Call 'kernel32::Process32NextW(p R1, p R2) i .R3'
    StrCmp $R3 0 0 ${ENSO_FIND}Loop
  StrCpy $R7 0
  ${ENSO_FIND}Free:
  System::Free $R2
  System::Call 'kernel32::CloseHandle(p R1)'
  ${ENSO_FIND}Done:
  StrCpy ${RESULT} $R7
  Pop $R7
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
!macroend

# 没有程序在跑就直接继续；更新时先等旧版自己退干净。等不到再走模板原来的提示和结束流程
!macro customCheckAppRunning
  StrCpy $R1 0
  ${do}
    !insertmacro ensoFindRunning $R0
    ${if} $R0 == 0
    ${orIfNot} ${isUpdated}
    ${orIf} $R1 == 30
      ${exitDo}
    ${endIf}
    Sleep 100
    IntOp $R1 $R1 + 1
  ${loop}
  ${if} $R0 == 1
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${endIf}
!macroend

!macro ensoUserPath OP
  System::Call 'Kernel32::SetEnvironmentVariable(t "ENSO_BIN", t "$INSTDIR\resources\bin")'
  Push $0
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); $$d=$$env:ENSO_BIN; $$p=@(([string]$$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)).Split(';') | Where-Object { $$_ -and $$_ -ne $$d }); if ('${OP}' -eq 'add') { $$p += $$d }; $$k.SetValue('Path', ($$p -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)"`
  Pop $0
  Pop $0
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
!macroend

# 用户 PATH 里有没有命令目录。读不出来（超过 NSIS 的字符串上限）也算没有，交给 PowerShell 处理
!macro ensoUserPathHas RESULT
  Push $R1
  Push $R2
  ReadRegStr $R1 HKCU "Environment" "Path"
  StrCpy $R1 ";$R1;"
  StrCpy $R2 ";$INSTDIR\resources\bin;"
  System::Call 'shlwapi::StrStrIW(w R1, w R2) i .R1'
  ${if} $R1 != 0
    StrCpy ${RESULT} 1
  ${else}
    StrCpy ${RESULT} 0
  ${endIf}
  Pop $R2
  Pop $R1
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
  !insertmacro ensoUserPathHas $0
  ${if} $0 == 0
    !insertmacro ensoUserPath add
  ${endIf}
  Pop $1
  Pop $0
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
  # 更新紧接着就装新版，目录不变，PATH 留着不动
  ${ifNot} ${isUpdated}
    # 更新在解压时被打断会留下它
    RMDir /r "$INSTDIR.new"
    !insertmacro ensoUserPath remove
  ${endIf}
!macroend
