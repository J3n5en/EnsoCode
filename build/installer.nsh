!include "getProcessInfo.nsh"
Var pid

# 安装目录里还有没有程序在跑，结果 1 / 0；枚举失败回退到模板，跳过无权访问的系统进程。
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
  System::Alloc 556
  Pop $R2
  StrCmp $R2 0 ${ENSO_FIND}Close
  System::Call '*$R2(i 556)'
  System::Call 'kernel32::Process32FirstW(p R1, p R2) i .R3'
  StrCmp $R3 0 ${ENSO_FIND}Free
  ${ENSO_FIND}Loop:
    System::Call '*$R2(i, i, i .R3)'
    StrCmp $R3 $R5 ${ENSO_FIND}Next
    System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i R3) p .R3'
    StrCmp $R3 0 ${ENSO_FIND}Next
    StrCpy $R4 ""
    System::Call 'kernel32::QueryFullProcessImageNameW(p R3, i 0, w .R4, *i ${NSIS_MAX_STRLEN}) i .s'
    System::Call 'kernel32::CloseHandle(p R3)'
    Pop $R3
    StrCmp $R3 0 ${ENSO_FIND}Next
    StrCpy $R4 $R4 $R6
    StrCmp $R4 "$INSTDIR\" ${ENSO_FIND}Free
  ${ENSO_FIND}Next:
    System::Call 'kernel32::Process32NextW(p R1, p R2) i .R3 ?e'
    Pop $R4
    StrCmp $R3 0 0 ${ENSO_FIND}Loop
  StrCmp $R4 18 0 ${ENSO_FIND}Free ; ERROR_NO_MORE_FILES
  StrCpy $R7 0
  ${ENSO_FIND}Free:
  System::Free $R2
  ${ENSO_FIND}Close:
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
    System::Call 'kernel32::SetEnvironmentVariableW(w "ENSO_PROCESS_ROOT", w "$INSTDIR\")'
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${endIf}
!macroend

!macro ensoUserPath OP
  System::Call 'Kernel32::SetEnvironmentVariable(t "ENSO_BIN", t "$INSTDIR\resources\bin")'
  Push $0
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$ErrorActionPreference='Stop'; $$k=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); $$d=$$env:ENSO_BIN; $$v=[string]$$k.GetValue('Path','','DoNotExpandEnvironmentNames'); $$p=@($$v.Split(';') | Where-Object { $$v -and $$_.Trim().Trim([char]34).TrimEnd('\') -ne $$d }); if ('${OP}' -eq 'add') { $$p += $$d }; $$k.SetValue('Path', ($$p -join ';'), 'ExpandString')"`
  Pop $0
  ${if} $0 != 0
    DetailPrint "Could not update user PATH ($0)"
  ${endIf}
  Pop $0
  SendMessage 0xFFFF 0x1A 0 "STR:Environment" /TIMEOUT=5000
!macroend

# 只有恰好一个规范路径时才跳过 PowerShell。长值、重复项、带引号等情况交给完整的注册表读写。
!macro ensoUserPathHas RESULT
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  StrCpy ${RESULT} 0
  ClearErrors
  ReadRegStr $R1 HKCU "Environment" "Path"
  ${ifNot} ${errors}
    StrCpy $R2 0
    StrCpy $R3 ""
    ${do}
      StrCpy $R4 $R1 1 $R2
      ${if} $R4 == ";"
      ${orIf} $R4 == ""
        ${if} $R3 == "$INSTDIR\resources\bin"
          IntOp ${RESULT} ${RESULT} + 1
        ${else}
          System::Call 'shlwapi::StrStrIW(w R3, w "$INSTDIR\resources\bin") p .s'
          Pop $R3
          ${if} $R3 != 0
            StrCpy ${RESULT} 0
            ${exitDo}
          ${endIf}
        ${endIf}
        StrCpy $R3 ""
      ${else}
        StrCpy $R3 "$R3$R4"
      ${endIf}
      IntOp $R2 $R2 + 1
    ${loopUntil} $R4 == ""
  ${endIf}
  Pop $R4
  Pop $R3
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
  ${if} $0 != 1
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
!macroend

# 在模板成功移走旧文件后执行。遇到锁文件取消时旧版仍需 PATH 和右键菜单。
!macro ensoAfterRemoveFiles
  # 只有新版安装器确认原地更新时才复用 PATH，换目录或旧版安装器仍走原有清理流程。
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--enso-same-dir" $R1
  ${if} ${errors}
  ${orIfNot} ${isUpdated}
    DeleteRegKey SHCTX "Software\Classes\Directory\shell\EnsoCode"
    DeleteRegKey SHCTX "Software\Classes\Directory\Background\shell\EnsoCode"
    !insertmacro ensoUserPath remove
  ${endIf}
!macroend
