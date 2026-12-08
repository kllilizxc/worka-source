; Snapshot only the values written by electron-builder's registryAddInstallInfo.
; A recovery record cannot select registry keys or values to import.
!macro workaRegValue action type section key name
  !if "${action}" == "save"
    ClearErrors
    ReadReg${type} $0 SHELL_CONTEXT "${key}" "${name}"
    ${IfNot} ${Errors}
      WriteINIStr "$workaTransaction\owner.ini" "${section}" "${name}" "$0"
      IfErrors workaStageFailed
    ${EndIf}
  !else
    ClearErrors
    ReadINIStr $0 "$workaTransaction\owner.ini" "${section}" "${name}"
    ${If} ${Errors}
      ClearErrors
      ReadReg${type} $1 SHELL_CONTEXT "${key}" "${name}"
      ${IfNot} ${Errors}
        DeleteRegValue SHELL_CONTEXT "${key}" "${name}"
        IfErrors workaRecoveryFailed
      ${EndIf}
    ${Else}
      ClearErrors
      ReadReg${type} $1 SHELL_CONTEXT "${key}" "${name}"
      ${If} ${Errors}
      ${OrIf} $1 != $0
        ClearErrors
        WriteReg${type} SHELL_CONTEXT "${key}" "${name}" "$0"
        IfErrors workaRecoveryFailed
      ${EndIf}
    ${EndIf}
  !endif
!macroend

!macro workaRegistry action
  !insertmacro workaRegValue ${action} Str install "${INSTALL_REGISTRY_KEY}" InstallLocation
  !insertmacro workaRegValue ${action} Str install "${INSTALL_REGISTRY_KEY}" KeepShortcuts
  !insertmacro workaRegValue ${action} Str install "${INSTALL_REGISTRY_KEY}" ShortcutName
  !insertmacro workaRegValue ${action} Str install "${INSTALL_REGISTRY_KEY}" MenuDirectory
  !insertmacro workaRegValue ${action} Str uninstall "${UNINSTALL_REGISTRY_KEY}" DisplayName
  !insertmacro workaRegValue ${action} Str uninstall "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
  !insertmacro workaRegValue ${action} Str uninstall "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !insertmacro workaRegValue ${action} Str uninstall "${UNINSTALL_REGISTRY_KEY}" QuietUninstallString
  !insertmacro workaRegValue ${action} Str uninstall "${UNINSTALL_REGISTRY_KEY}" DisplayIcon
  !insertmacro workaRegValue ${action} Str uninstall "${UNINSTALL_REGISTRY_KEY}" Publisher
  !insertmacro workaRegValue ${action} Str uninstall "${UNINSTALL_REGISTRY_KEY}" Comments
  !insertmacro workaRegValue ${action} DWORD uninstall "${UNINSTALL_REGISTRY_KEY}" NoModify
  !insertmacro workaRegValue ${action} DWORD uninstall "${UNINSTALL_REGISTRY_KEY}" NoRepair
  !insertmacro workaRegValue ${action} DWORD uninstall "${UNINSTALL_REGISTRY_KEY}" EstimatedSize
  ClearErrors
!macroend
