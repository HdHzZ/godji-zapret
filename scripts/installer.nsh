!macro customInit
  Push $R8
  ReadRegStr $R8 HKLM "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $R8 != ""
    SetShellVarContext current
    ${If} ${FileExists} "$R8\zapret-core\best-config.txt"
    ${AndIfNot} ${FileExists} "$LOCALAPPDATA\GodjiZapret\settings\strategy.txt"
      CreateDirectory "$LOCALAPPDATA\GodjiZapret\settings"
      CopyFiles /SILENT "$R8\zapret-core\best-config.txt" "$LOCALAPPDATA\GodjiZapret\settings\strategy.txt"
    ${EndIf}
    ${If} $installMode == "all"
      SetShellVarContext all
    ${EndIf}
  ${EndIf}
  Pop $R8
!macroend
