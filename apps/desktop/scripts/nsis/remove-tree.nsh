; The pinned NSIS RMDir /r follows directory junctions. Only descend into
; ordinary directories, so a link in an old installation cannot erase data.
Function workaRemoveTree
  Exch $R0
  Push $R1
  Push $R2
  Push $R3
  System::Call 'kernel32::GetFileAttributesW(w R0) i.R3'
  ${If} $R3 != -1
    IntOp $R3 $R3 & 0x400
    ${If} $R3 == 0
      ; One native wildcard delete per directory covers the bulk of the runtime.
      Delete "$R0\*.*"
      FindFirst $R1 $R2 "$R0\*.*"
      ${DoWhile} $R2 != ""
        ${If} $R2 != "."
        ${AndIf} $R2 != ".."
          ${If} ${FileExists} "$R0\$R2\*.*"
            Push "$R0\$R2"
            Call workaRemoveTree
          ${EndIf}
        ${EndIf}
        FindNext $R1 $R2
      ${Loop}
      FindClose $R1
    ${EndIf}
    RMDir "$R0"
  ${EndIf}
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd
