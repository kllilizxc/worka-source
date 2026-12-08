; Keep electron-builder's assisted UI, process check, registry, shortcuts and
; separately compiled uninstaller. Only its installer section needs replacing:
; stock uninstalls first and then CopyFiles the entire expanded archive.
!ifndef BUILD_UNINSTALLER
  !define WORKA_INSTALLER_DIR "${__FILEDIR__}"
  !macro customHeader
    !include "${WORKA_INSTALLER_DIR}\remove-tree.nsh"
  !macroend
  !macro customInit
    ; makensis searches its working directory first for installSection.nsh.
    ; All later builder helpers are already on its include path.
    !cd "${WORKA_INSTALLER_DIR}"
  !macroend
!endif

!macro customUnInstall
  ; Keep the stock uninstaller's registry/shortcut ownership; only extend its
  ; process check to the Electron executable behind the stable root launcher.
  ${If} ${FileExists} "$INSTDIR\Worka-runtime.exe"
    nsExec::Exec '"$INSTDIR\Worka.exe" --worka-check-idle "$INSTDIR"'
    Pop $0
    ${If} $0 != "0"
      MessageBox MB_OK|MB_ICONSTOP "Close Worka before uninstalling." /SD IDOK
      Abort
    ${EndIf}
  ${EndIf}
!macroend
