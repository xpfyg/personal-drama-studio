; Custom NSIS hooks for TuotuDrama Windows installer & uninstaller
; 1. Tree-kills TuotuDrama.exe (including Electron UtilityProcess backend & child ffmpeg/ffprobe)
; 2. Releases $INSTDIR working-directory lock (SetOutPath $TEMP)
; 3. Pre-cleans previous HKCU/HKLM InstallLocation in-place on the same drive and clears stale
;    UninstallString so old v1.0~v1.3 uninstallers never hit cross-drive `un.atomicRMDir` (D:\ -> C:\Temp)
; 4. Replaces `un.atomicRMDir` in new uninstallers with same-drive `RMDir /r "$INSTDIR"`

!macro customCheckAppRunning
  Push $0
  Push $1
  SetOutPath $TEMP
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"'
  Pop $0
  Sleep 600

  !ifndef BUILD_UNINSTALLER
    ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $1 != ""
      ${If} ${FileExists} "$1\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$1\${UNINSTALL_FILENAME}"
        RMDir /r "$1"
      ${EndIf}
      DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
      DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
    ${EndIf}

    ReadRegStr $1 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $1 != ""
      ${If} ${FileExists} "$1\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$1\${UNINSTALL_FILENAME}"
        RMDir /r "$1"
      ${EndIf}
      DeleteRegValue HKLM "${UNINSTALL_REGISTRY_KEY}" "UninstallString"
      DeleteRegValue HKLM "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"
    ${EndIf}
    ClearErrors
  !endif

  Pop $1
  Pop $0
!macroend

!macro customRemoveFiles
  Push $0
  SetOutPath $TEMP
  nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"'
  Pop $0
  Sleep 500
  RMDir /r "$INSTDIR"
  ${If} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    Sleep 1200
    nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM "${APP_EXECUTABLE_FILENAME}"'
    Pop $0
    RMDir /r "$INSTDIR"
  ${EndIf}
  ClearErrors
  Pop $0
!macroend

!macro customUnInstallCheck
  ${If} $R0 != 0
    Push $1
    SetOutPath $TEMP
    ReadRegStr $1 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
    DetailPrint "Recovering from old uninstaller exit code $R0 by cleaning $1 directly..."
    ${If} $1 != ""
      ${If} ${FileExists} "$1\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$1\${UNINSTALL_FILENAME}"
        RMDir /r "$1"
      ${EndIf}
    ${EndIf}
    ClearErrors
    Pop $1
  ${EndIf}
!macroend

!macro customUnInstallCheckCurrentUser
  ${If} $R0 != 0
    Push $1
    SetOutPath $TEMP
    ReadRegStr $1 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    DetailPrint "Recovering from old uninstaller exit code $R0 by cleaning $1 directly..."
    ${If} $1 != ""
      ${If} ${FileExists} "$1\${APP_EXECUTABLE_FILENAME}"
      ${OrIf} ${FileExists} "$1\${UNINSTALL_FILENAME}"
        RMDir /r "$1"
      ${EndIf}
    ${EndIf}
    ClearErrors
    Pop $1
  ${EndIf}
!macroend
