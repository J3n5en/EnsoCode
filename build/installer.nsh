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

# 后台预解压：新版下载完之后应用先跑 `Setup.exe --enso-preextract /S`，把 app-*.7z 解到
# $INSTDIR 旁边的一次性目录并校验，最后原子写下 stage.json。用户点「重启更新」时正式安装器认这
# 份记录，直接改名就位，省掉解压和全目录复验。记录之外什么都不认：不按前缀扫目录，也不删别人
# 建的目录。命令行参数、退出码和 stage.json 字段见 PR 正文的「给 PR 2 的契约」。
!define ENSO_STAGE_MARK ".staged-"
!define ENSO_STAGE_DIR "$LOCALAPPDATA\enso-code-updater"
!define ENSO_STAGE_RECORD "$LOCALAPPDATA\enso-code-updater\stage.json"
!define ENSO_STAGE_TMP "$LOCALAPPDATA\enso-code-updater\stage.json.tmp"

# 只有安装器脚本用到这三个变量；卸载器脚本共用这个 include，声明了没人用会触发 6001 警告。
!ifndef BUILD_UNINSTALLER
  Var /GLOBAL ensoPreextractMode
  Var /GLOBAL ensoStageSuffix
  Var /GLOBAL ensoStageOwned
!endif

# 峰值要同时放得下 $PLUGINSDIR 里的 7z 副本和整棵解压产物：按产物的 1.5 倍再留 64MB。
# 拿不到卷信息就不拦，交给后续解压自己的错误处理。
!macro ensoCheckStageSpace
  ${GetRoot} "$INSTDIR" $R2
  ${DriveSpace} "$R2" "/D=F /S=M" $R0
  ${if} $R0 != ""
    IntOp $R1 $stageBytes / 1048576
    IntOp $R1 $R1 * 3
    IntOp $R1 $R1 / 2
    IntOp $R1 $R1 + 64
    ${if} $R0 < $R1
      DetailPrint "Not enough space for background extraction: $R0 MB free, $R1 MB needed."
      SetErrorLevel 2
      Quit
    ${endif}
  ${endif}
!macroend

# dir 里的反斜杠写成 \\：Node 侧 JSON.parse 直接拿到真实路径，安装器只取尾部 GUID，从不反转义。
!macro ensoWriteStageRecord
  StrCpy $R4 0
  StrCpy $R5 ""
  ensoStageEscape:
    StrCpy $R6 $stageDir 1 $R4
    StrCmp $R6 "" ensoStageEscaped
    StrCmp $R6 "\" 0 +2
    StrCpy $R6 "\\"
    StrCpy $R5 "$R5$R6"
    IntOp $R4 $R4 + 1
    Goto ensoStageEscape
  ensoStageEscaped:

  # Unix 秒：FILETIME 是 1601 起的 100ns 计数，除以 10^7 再减 11644473600。
  System::Call 'kernel32::GetSystemTimeAsFileTime(*l .R7)'
  System::Int64Op $R7 / 10000000
  Pop $R7
  System::Int64Op $R7 - 11644473600
  Pop $R7
  CreateDirectory "${ENSO_STAGE_DIR}"
  Delete "${ENSO_STAGE_TMP}"
  ClearErrors
  FileOpen $R4 "${ENSO_STAGE_TMP}" w
  ${if} ${errors}
    Goto ensoStageRecordFailed
  ${endif}
  FileWrite $R4 "{$\r$\n"
  FileWrite $R4 '  "version": "${VERSION}",$\r$\n'
  FileWrite $R4 '  "arch": "$packageArch",$\r$\n'
  FileWrite $R4 '  "bytes": $stageBytes,$\r$\n'
  FileWrite $R4 '  "files": $stageFiles,$\r$\n'
  FileWrite $R4 '  "completedAt": $R7,$\r$\n'
  FileWrite $R4 '  "dir": "$R5"$\r$\n'
  FileWrite $R4 "}$\r$\n"
  FileClose $R4
  # Rename 不覆盖既有文件：旧记录先删掉。写不成新记录就等于没预解压过。
  Delete "${ENSO_STAGE_RECORD}"
  ClearErrors
  Rename "${ENSO_STAGE_TMP}" "${ENSO_STAGE_RECORD}"
  ${ifNot} ${errors}
    Goto ensoStageRecordDone
  ${endif}
  Delete "${ENSO_STAGE_TMP}"
  ensoStageRecordFailed:
    ${if} $stageDir != ""
    ${andIf} $ensoStageOwned == 1
      RMDir /r "$stageDir"
    ${endif}
    StrCpy $stageDir ""
    SetErrorLevel 2
    Quit
  ensoStageRecordDone:
!macroend

# 认领：记录里的 version/arch/bytes/files 必须逐字等于本次编译期常量，dir 必须精确指向
# $INSTDIR 同级的 .staged-{GUID}。任何一项不符就当没有记录，目录本身一个字都不动。
!macro ensoClaimStage
  StrCpy $stageDir ""
  ${ifNot} ${FileExists} "${ENSO_STAGE_RECORD}"
    Goto ensoClaimEnd
  ${endif}
  ClearErrors
  FileOpen $R0 "${ENSO_STAGE_RECORD}" r
  ${if} ${errors}
    Goto ensoClaimEnd
  ${endif}
  StrCpy $R1 4
  StrCpy $R2 ""
  ${do}
    ClearErrors
    FileRead $R0 $R3
    ${if} ${errors}
      ${exitDo}
    ${endif}
    StrCpy $R3 $R3 -2
    ${if} $R3 == '  "version": "${VERSION}",'
    ${orIf} $R3 == '  "arch": "$packageArch",'
    ${orIf} $R3 == '  "bytes": $stageBytes,'
    ${orIf} $R3 == '  "files": $stageFiles,'
      IntOp $R1 $R1 - 1
    ${else}
      StrCpy $R4 $R3 9
      ${if} $R4 == '  "dir": '
        StrCpy $R2 $R3 "" 10
        StrCpy $R2 $R2 -1
      ${endif}
    ${endif}
  ${loop}
  FileClose $R0
  ${if} $R1 != 0
    Goto ensoClaimEnd
  ${endif}
  StrLen $R4 $R2
  ${if} $R4 < 55
    Goto ensoClaimEnd
  ${endif}
  StrCpy $R5 $R2 38 -38
  StrCpy $R6 $R2 8 -46
  StrCpy $R7 $R5 1
  StrCpy $R8 $R5 1 -1
  ${if} $R6 != "${ENSO_STAGE_MARK}"
  ${orIf} $R7 != "{"
  ${orIf} $R8 != "}"
    Goto ensoClaimEnd
  ${endif}
  StrCpy $R6 "$INSTDIR${ENSO_STAGE_MARK}$R5"
  ${ifNot} ${FileExists} "$R6\${APP_EXECUTABLE_FILENAME}"
    Goto ensoClaimEnd
  ${endif}
  StrCpy $stageDir $R6
  # 记录里的字节数/文件数只是快速预筛；被截断过的产物只有全量复验才发现。
  !insertmacro verifyPackage "$stageDir" ensoClaimHit
  StrCpy $stageDir ""
  Goto ensoClaimEnd
  ensoClaimHit:
  StrCpy $ensoStageOwned 0
  ensoClaimEnd:
!macroend
