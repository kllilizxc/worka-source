!include installer.nsh
!include registration.nsh
; The pinned builder declares these old-uninstall helpers unconditionally.
!pragma warning disable 6010

!ifndef APP_64
  !error "Worka's installer requires a Windows x64 7z payload."
!endif
!ifdef ZIP_COMPRESSION
  !error "Worka's installer requires 7z."
!endif
!ifmacrodef customFiles_x64
  !error "Keep every payload file inside the verified 7z archive."
!endif

Var /GLOBAL workaTransaction
Var /GLOBAL workaRegistered
Var /GLOBAL workaTarget
Var /GLOBAL workaError
Var /GLOBAL keepShortcuts
Var /GLOBAL workaUpdateRound
Var /GLOBAL workaDataRoot
Var /GLOBAL workaDeferred
Var /GLOBAL workaGate

InitPluginsDir
SetDetailsPrint none
; .onInit sets OUTDIR to INSTDIR, which can create and lock an empty target.
SetOutPath "$PLUGINSDIR"
; The NSIS GetFullPathName instruction can fail for a fresh /D= target.
System::Call 'kernel32::GetFullPathNameW(w "$INSTDIR", i ${NSIS_MAX_STRLEN}, w .r0, p 0) i.r1'
${If} $1 == 0
${OrIf} $1 >= ${NSIS_MAX_STRLEN}
  Goto workaCollision
${EndIf}
StrCpy $INSTDIR "$0"
StrCpy $appExe "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
StrCpy $workaTransaction "$INSTDIR.worka-setup"
; Full and differential installation share the same native product mutex.
System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Global\Worka-Update-${APP_GUID}") p.r0'
StrCpy $workaGate "$0"
System::Call 'kernel32::WaitForSingleObject(p r0, i 0) i.r1'
${If} $1 != 0
${AndIf} $1 != 128
  StrCpy $workaError "Another Worka update is in progress."
  Goto workaFail
${EndIf}
ReadEnvStr $workaUpdateRound WORKA_UPDATE_ROUND_ID
ReadEnvStr $workaDataRoot WORKA_UPDATE_DATA_ROOT
StrCpy $workaDeferred "false"
ReadRegStr $workaRegistered SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
!insertmacro setLinkVars

; Never traverse a junction as a transaction root or installation destination.
!macro requirePlainDirectory path
  StrCpy $3 "${path}"
  ${Do}
    System::Call 'kernel32::GetFileAttributesW(w r3) i.r0'
    ${If} $0 != -1
      IntOp $0 $0 & 0x400
      ${If} $0 != 0
        StrCpy $workaError "Choose the actual directory rather than a reparse point: $3"
        Goto workaFail
      ${EndIf}
    ${EndIf}
    ${GetParent} "$3" $1
    ${If} $1 == ""
    ${OrIf} $1 == $3
      ${ExitDo}
    ${EndIf}
    StrCpy $3 $1
  ${Loop}
!macroend
!insertmacro requirePlainDirectory "$INSTDIR"
!insertmacro requirePlainDirectory "$workaTransaction"

; Compare path components so Worka and WorkaBackups are distinct. Never
; install over, or retire, a directory containing the writable profile.
!macro requireSeparateDirectories left right
  StrCpy $0 "${left}\"
  StrLen $1 $0
  StrCpy $2 "${right}\" $1
  StrCmp $0 $2 workaCollision
  StrCpy $0 "${right}\"
  StrLen $1 $0
  StrCpy $2 "${left}\" $1
  StrCmp $0 $2 workaCollision
!macroend
; Resolve *physical* paths for existing directories. NT device paths unify SUBST,
; drive aliases, junctions and 8.3 names, and also represent network shares.
!macro physicalDirectory path output
  System::Call 'kernel32::CreateFileW(w "${path}", i 0, i 7, p 0, i 3, i 0x02000000, p 0) p.r0'
  StrCmp $0 -1 workaCollision
  System::Call 'kernel32::GetFinalPathNameByHandleW(p r0, w .r1, i ${NSIS_MAX_STRLEN}, i 2) i.r2'
  System::Call 'kernel32::CloseHandle(p r0)'
  ${If} $2 == 0
  ${OrIf} $2 >= ${NSIS_MAX_STRLEN}
    Goto workaCollision
  ${EndIf}
  StrCpy ${output} "$1"
!macroend

!macro requireSeparateProfile profile tree
  !insertmacro requireSeparateDirectories "${profile}" "${tree}"
  ${If} ${FileExists} "${profile}\*.*"
  ${AndIf} ${FileExists} "${tree}\*.*"
    !insertmacro physicalDirectory "${profile}" $5
    !insertmacro physicalDirectory "${tree}" $6
    !insertmacro requireSeparateDirectories "$5" "$6"
  ${EndIf}
!macroend

!macro protectWorkaProfiles tree
  ; Electron uses the current user's profile even for a machine-wide install.
  ReadEnvStr $4 APPDATA
  !insertmacro requireSeparateProfile "$4\${PRODUCT_FILENAME}" "${tree}"
  ReadEnvStr $4 WORKA_DESKTOP_DATA_DIR
  ${If} $4 != ""
    System::Call 'kernel32::GetFullPathNameW(w r4, i ${NSIS_MAX_STRLEN}, w .r4, p 0) i.r1'
    ${If} $1 == 0
    ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
      Goto workaCollision
    ${EndIf}
    !insertmacro requireSeparateProfile "$4" "${tree}"
  ${EndIf}
!macroend

!insertmacro protectWorkaProfiles "$INSTDIR"
!insertmacro protectWorkaProfiles "$workaTransaction"
${If} $workaRegistered != ""
  !insertmacro protectWorkaProfiles "$workaRegistered"
${EndIf}

!macro clearCommittedMarker
  ${If} ${FileExists} "$INSTDIR\.worka-setup.ini"
    ReadINIStr $0 "$INSTDIR\.worka-setup.ini" Worka Target
    StrCmp $0 "$INSTDIR" 0 workaRecoveryFailed
    ClearErrors
    Delete "$INSTDIR\.worka-setup.ini"
    IfErrors workaRecoveryFailed
  ${EndIf}
!macroend

!macro cleanWorkaTransaction
  ; Keep the journal until recursive cleanup finishes, even after a crash.
  Push "$workaTransaction\previous"
  Call workaRemoveTree
  Push "$workaTransaction\candidate"
  Call workaRemoveTree
  IfFileExists "$workaTransaction\previous\*.*" workaRecoveryFailed
  IfFileExists "$workaTransaction\candidate\*.*" workaRecoveryFailed
  Delete "$workaTransaction\recovery.exe"
  Delete "$workaTransaction\candidate-started.json"
  Delete "$workaTransaction\candidate-started.json.tmp-*"
  Delete "$workaTransaction\registry-owner.ini"
  Delete "$workaTransaction\registry-owner.ini.tmp-*"
  Delete "$workaTransaction\owner.ini"
  Delete "$workaTransaction\owner.ini.tmp-*"
  RMDir "$workaTransaction"
!macroend

!macro workaRestoreInstall
  ; Move aside only the candidate created by this transaction.
  ReadINIStr $0 "$INSTDIR\.worka-setup.ini" Worka Target
  ${If} $0 == "$INSTDIR"
    ClearErrors
    Rename "$INSTDIR" "$workaTransaction\candidate"
    IfErrors workaRecoveryFailed
  ${EndIf}
  ${If} ${FileExists} "$workaTransaction\previous\*.*"
    !insertmacro requirePlainDirectory "$workaTransaction\previous"
    RMDir "$INSTDIR"
    ClearErrors
    Rename "$workaTransaction\previous" "$INSTDIR"
    IfErrors workaRecoveryFailed
  ${EndIf}
  ReadINIStr $0 "$workaTransaction\owner.ini" Worka RegistrySaved
  ${If} $0 == "1"
    !insertmacro workaRegistry restore
    ; This pinned NSIS considers a key with values but no subkeys "empty".
    ; Retain the product keys after restoring their values.
  ${EndIf}
!macroend

; An interrupted rename leaves the old tree on the destination volume. An
; interrupted cleanup must never roll back to a half-deleted backup.
RMDir "$workaTransaction"
${If} ${FileExists} "$workaTransaction\*.*"
  ReadINIStr $0 "$workaTransaction\owner.ini" Worka Target
  StrCmp $0 "$INSTDIR" 0 workaCollision
  ReadINIStr $0 "$workaTransaction\owner.ini" Worka RoundId
  ${If} $0 != ""
    ; The shared startup commit wins even if cleanup has not yet mirrored it
    ; into the old installer flag. Never restore a partly deleted committed tree.
    !insertmacro requirePlainDirectory "$workaTransaction\recovery.exe"
    nsExec::Exec '"$workaTransaction\recovery.exe" --worka-setup-status "$INSTDIR"'
    Pop $0
    ${If} $0 == "0"
      WriteINIStr "$workaTransaction\owner.ini" Worka Committed 1
      IfErrors workaRecoveryFailed
    ${ElseIf} $0 != "3"
      Goto workaRecoveryFailed
    ${EndIf}
  ${EndIf}
  ReadINIStr $0 "$workaTransaction\owner.ini" Worka Committed
  ${If} $0 != "1"
    !insertmacro workaRestoreInstall
    ReadRegStr $workaRegistered SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${Else}
    ; The next transaction must never mistake this committed app for its candidate.
    !insertmacro clearCommittedMarker
  ${EndIf}
  !insertmacro cleanWorkaTransaction
  IfFileExists "$workaTransaction\*.*" workaRecoveryFailed
${EndIf}

; A removed installation may leave an obsolete registry entry. Preserve its
; metadata in the journal, but there is no source tree to retire.
${If} $workaRegistered != ""
${AndIfNot} ${FileExists} "$workaRegistered\*.*"
  StrCpy $workaRegistered ""
${EndIf}

${If} $workaRegistered != ""
${AndIf} $workaRegistered != "$INSTDIR"
  ClearErrors
  CreateDirectory "$INSTDIR"
  IfErrors workaCollision
  !insertmacro physicalDirectory "$INSTDIR" $4
  !insertmacro physicalDirectory "$workaRegistered" $5
  !insertmacro requireSeparateDirectories "$4" "$5"
${EndIf}

!insertmacro protectWorkaProfiles "$INSTDIR"

; A broken install with one remaining executable can be repaired. A foreign
; non-empty folder requires the user to choose another destination.
RMDir "$INSTDIR"
${If} ${FileExists} "$INSTDIR\*.*"
  StrCmp $workaRegistered "$INSTDIR" 0 workaCollision
  ReadRegStr $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !insertmacro GetInQuotes $1 "$0"
  StrCmp $1 "$INSTDIR\${UNINSTALL_FILENAME}" 0 workaCollision
  ${IfNot} ${FileExists} "$appExe"
  ${AndIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
    Goto workaCollision
  ${EndIf}
${EndIf}

; Verify ownership before retiring a different registered installation.
${If} $workaRegistered != ""
${AndIf} $workaRegistered != "$INSTDIR"
  !insertmacro requirePlainDirectory "$workaRegistered"
  ReadRegStr $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
  !insertmacro GetInQuotes $1 "$0"
  StrCmp $1 "$workaRegistered\${UNINSTALL_FILENAME}" 0 workaCollision
  IfFileExists "$workaRegistered\${APP_EXECUTABLE_FILENAME}" 0 workaCollision
  IfFileExists "$workaRegistered\${UNINSTALL_FILENAME}" 0 workaCollision
${EndIf}

ClearErrors
CreateDirectory "$workaTransaction"
WriteINIStr "$workaTransaction\owner.ini" Worka Target "$INSTDIR"
WriteINIStr "$workaTransaction\owner.ini" Worka InstallKey "${INSTALL_REGISTRY_KEY}"
WriteINIStr "$workaTransaction\owner.ini" Worka UninstallKey "${UNINSTALL_REGISTRY_KEY}"
CreateDirectory "$workaTransaction\candidate"
IfErrors workaStageFailed
!insertmacro workaRegistry save
WriteINIStr "$workaTransaction\owner.ini" Worka RegistrySaved 1
IfErrors workaStageFailed
SetCompress off
File "/oname=$PLUGINSDIR\worka.7z" "${APP_64}"
SetCompress auto
File "/oname=$PLUGINSDIR\worka-7za.exe" "${WORKA_7ZA}"
IfErrors workaStageFailed
; Use the encoder's matching decoder. Its exit status covers partial writes
; and CRC failures as well as a corrupt/missing archive.
nsExec::Exec '"$PLUGINSDIR\worka-7za.exe" x -y -bd "-o$workaTransaction\candidate" -- "$PLUGINSDIR\worka.7z"'
Pop $0
StrCmp $0 "0" 0 workaStageFailed
IfFileExists "$workaTransaction\candidate\${APP_EXECUTABLE_FILENAME}" 0 workaStageFailed
IfFileExists "$workaTransaction\candidate\resources\app.asar" 0 workaStageFailed
IfFileExists "$workaTransaction\candidate\resources\runtime\release.json" 0 workaStageFailed
SetOutPath "$workaTransaction\candidate"
File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
!ifdef UNINSTALLER_ICON
  File /oname=uninstallerIcon.ico "${UNINSTALLER_ICON}"
!endif
SetOutPath "$workaTransaction\candidate\resources\installer-7zip"
File "/oname=LICENSE.txt" "${WORKA_7ZA_LICENSES}\LICENSE.txt"
File "/oname=COPYING" "${WORKA_7ZA_LICENSES}\COPYING"
WriteINIStr "$workaTransaction\candidate\.worka-setup.ini" Worka Target "$INSTDIR"
${If} ${FileExists} "$workaTransaction\candidate\Worka-runtime.exe"
  WriteINIStr "$workaTransaction\candidate\.worka-install.ini" Worka Format 1
  WriteINIStr "$workaTransaction\candidate\.worka-install.ini" Worka Target "$INSTDIR"
  WriteINIStr "$workaTransaction\candidate\.worka-install.ini" Worka InstallKey "${INSTALL_REGISTRY_KEY}"
  WriteINIStr "$workaTransaction\candidate\.worka-install.ini" Worka UninstallKey "${UNINSTALL_REGISTRY_KEY}"
  WriteINIStr "$workaTransaction\candidate\.worka-install.ini" Worka Uninstaller "${UNINSTALL_FILENAME}"
  WriteINIStr "$workaTransaction\candidate\.worka-install.ini" Worka Version "${VERSION}"
  WriteINIStr "$workaTransaction\candidate\.worka-install.ini" Worka Edition "${WORKA_EDITION}"
  ${If} $workaUpdateRound != ""
  ${AndIf} $workaDataRoot != ""
  ${AndIf} $workaRegistered == $INSTDIR
    StrCpy $workaDeferred "true"
    !insertmacro requirePlainDirectory "$workaDataRoot"
    !insertmacro requireSeparateProfile "$workaDataRoot" "$INSTDIR"
    !insertmacro requireSeparateProfile "$workaDataRoot" "$workaTransaction"
    WriteINIStr "$workaTransaction\owner.ini" Worka RoundId "$workaUpdateRound"
    WriteINIStr "$workaTransaction\owner.ini" Worka DataRoot "$workaDataRoot"
    WriteINIStr "$workaTransaction\owner.ini" Worka Version "${VERSION}"
    WriteINIStr "$workaTransaction\owner.ini" Worka Edition "${WORKA_EDITION}"
    CopyFiles /SILENT "$workaTransaction\candidate\${APP_EXECUTABLE_FILENAME}" "$workaTransaction\recovery.exe"
    IfErrors workaStageFailed
    nsExec::Exec '"$workaTransaction\recovery.exe" --worka-setup-mark "$INSTDIR" files-staged'
    Pop $0
    StrCmp $0 "0" 0 workaStageFailed
  ${EndIf}
${EndIf}
SetOutPath "$PLUGINSDIR"
IfErrors workaStageFailed

; On relocation, processes still run from the registered source directory.
StrCpy $workaTarget "$INSTDIR"
${If} $workaRegistered != ""
  StrCpy $INSTDIR "$workaRegistered"
${EndIf}
!insertmacro CHECK_APP_RUNNING
StrCpy $INSTDIR "$workaTarget"
; The visible launch entry is no longer the Electron/Node worker executable.
${If} ${FileExists} "$workaTransaction\candidate\Worka-runtime.exe"
  nsExec::Exec '"$workaTransaction\candidate\${APP_EXECUTABLE_FILENAME}" --worka-check-idle "$INSTDIR"'
  Pop $0
  StrCmp $0 "0" 0 workaSwapFailed
${EndIf}

StrCpy $keepShortcuts "false"
!insertmacro setIsTryToKeepShortcuts
${If} $isTryToKeepShortcuts == "true"
${AndIf} ${FileExists} "$appExe"
  ReadRegStr $keepShortcuts SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" KeepShortcuts
${EndIf}

${If} ${FileExists} "$INSTDIR\*.*"
  !insertmacro protectWorkaProfiles "$INSTDIR"
  ClearErrors
  Rename "$INSTDIR" "$workaTransaction\previous"
  IfErrors workaSwapFailed
${EndIf}
ClearErrors
Rename "$workaTransaction\candidate" "$INSTDIR"
${If} ${Errors}
  ${If} ${FileExists} "$workaTransaction\previous\*.*"
    ClearErrors
    Rename "$workaTransaction\previous" "$INSTDIR"
    IfErrors workaRecoveryFailed
  ${EndIf}
  Goto workaSwapFailed
${EndIf}
${If} $workaDeferred == "true"
  nsExec::Exec '"$workaTransaction\recovery.exe" --worka-setup-mark "$INSTDIR" files-switched'
  Pop $0
  StrCmp $0 "0" 0 workaRegisterFailed
${EndIf}

; Register only a complete, promoted tree. Keep the old install and metadata
; recoverable until registry writes and their readback have succeeded.
ClearErrors
!insertmacro registryAddInstallInfo
IfErrors workaRegisterFailed
ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
StrCmp $0 "$INSTDIR" 0 workaRegisterFailed
ReadRegStr $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
StrCmp $0 "${VERSION}" 0 workaRegisterFailed
ReadRegStr $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
!insertmacro GetInQuotes $1 "$0"
StrCmp $1 "$INSTDIR\${UNINSTALL_FILENAME}" 0 workaRegisterFailed
ClearErrors
${If} $workaDeferred == "true"
  WriteINIStr "$workaTransaction\owner.ini" Worka CandidateReady 1
  IfErrors workaRegisterFailed
  nsExec::Exec '"$workaTransaction\recovery.exe" --worka-setup-mark "$INSTDIR" registered'
  Pop $0
  StrCmp $0 "0" 0 workaRegisterFailed
${Else}
  WriteINIStr "$workaTransaction\owner.ini" Worka Committed 1
  IfErrors workaRegisterFailed
${EndIf}
!insertmacro addStartMenuLink $keepShortcuts
!insertmacro addDesktopLink $keepShortcuts
${If} $workaDeferred != "true"
  !insertmacro clearCommittedMarker
  !insertmacro cleanWorkaTransaction
${EndIf}
${If} $workaRegistered != ""
${AndIf} $workaRegistered != "$INSTDIR"
  ; The previous uninstaller would delete the newly registered product keys.
  ; The source tree is retired only after the new registration is durable.
  !insertmacro protectWorkaProfiles "$workaRegistered"
  Push "$workaRegistered"
  Call workaRemoveTree
  ${If} ${FileExists} "$workaRegistered\*.*"
    StrCpy $workaError "${PRODUCT_NAME} is installed at $INSTDIR. Setup could not remove all files at the previous location: $workaRegistered"
    Goto workaFail
  ${EndIf}
${EndIf}

StrCpy $launchLink "$appExe"
IfFileExists "$newStartMenuLink" 0 +2
  StrCpy $launchLink "$newStartMenuLink"
; Do not hold the installer mutex while the independent startup verifier runs.
System::Call 'kernel32::ReleaseMutex(p $workaGate)'
System::Call 'kernel32::CloseHandle(p $workaGate)'
StrCpy $workaGate 0
${If} $workaDeferred == "true"
  HideWindow
  Exec '"$workaTransaction\recovery.exe" --worka-full "$INSTDIR"'
  Goto workaDone
${EndIf}
${If} ${isForceRun}
${AndIf} ${Silent}
  HideWindow
  !insertmacro StartApp
${EndIf}
Goto workaDone

workaRegisterFailed:
  !insertmacro workaRestoreInstall
  StrCpy $workaError "Could not register ${PRODUCT_NAME} at the new location."
  Goto workaCleanFailure
workaCollision:
  StrCpy $workaError "Choose an empty directory or the registered ${PRODUCT_NAME} installation."
  Goto workaFail
workaStageFailed:
  StrCpy $workaError "The ${PRODUCT_NAME} package could not be completely extracted. Check disk space and retry."
  Goto workaCleanFailure
workaSwapFailed:
  StrCpy $workaError "Close applications using the ${PRODUCT_NAME} installation directory and retry."
workaCleanFailure:
  SetOutPath "$PLUGINSDIR"
  !insertmacro cleanWorkaTransaction
  Goto workaFail
workaRecoveryFailed:
  StrCpy $workaError "Could not finish recovering ${PRODUCT_NAME}. Close applications using the folder and rerun setup. Recovery files: $workaTransaction"
workaFail:
  DetailPrint "$workaError"
  MessageBox MB_OK|MB_ICONSTOP "$workaError" /SD IDOK
  SetErrorLevel 2
  Quit
workaDone:
SetErrorLevel 0
