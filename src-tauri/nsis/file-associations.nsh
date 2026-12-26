!include LogicLib.nsh
!include nsDialogs.nsh

!define DF_CLASSES "Software\Classes"
!define DF_VOXL_PROGID "DragonFruit Scene File"

!macro DF_AssociationTypes ACTION
  !insertmacro ${ACTION} voxl "${DF_VOXL_PROGID}" "DragonFruit scene (.voxl)" 0 26
  !insertmacro ${ACTION} stl DragonFruit.stl "STL model (.stl)" 0 44
  !insertmacro ${ACTION} obj DragonFruit.obj "OBJ model (.obj)" 0 62
  !insertmacro ${ACTION} 3mf DragonFruit.3mf "3MF model (.3mf)" 0 80
  !insertmacro ${ACTION} lys DragonFruit.lys "Lychee scene (.lys)" 152 26
  !insertmacro ${ACTION} chitubox DragonFruit.chitubox "ChiTuBox scene (.chitubox)" 152 44
  !insertmacro ${ACTION} ctp DragonFruit.ctp "ChiTuBox project (.ctp)" 152 62
!macroend

!macro DF_DeclareAssociation EXT PROGID LABEL X Y
  Var DF_Assoc_${EXT}
  Var DF_Checkbox_${EXT}
!macroend

!insertmacro DF_AssociationTypes DF_DeclareAssociation
Var DF_AssociationsLoaded

!macro DF_LoadAssociation EXT PROGID LABEL X Y
  ClearErrors
  ReadRegStr $0 SHCTX "${DF_CLASSES}\.${EXT}\OpenWithProgids" "${PROGID}"
  ${If} ${Errors}
    StrCpy $DF_Assoc_${EXT} ${BST_UNCHECKED}
  ${Else}
    StrCpy $DF_Assoc_${EXT} ${BST_CHECKED}
  ${EndIf}
!macroend

Function DF_LoadAssociationChoices
  ${If} $DF_AssociationsLoaded == 1
    Return
  ${EndIf}
  StrCpy $DF_AssociationsLoaded 1
  !insertmacro DF_AssociationTypes DF_LoadAssociation
  ; Retain the existing VOXL choice when upgrading from Tauri's default association.
  ReadRegStr $0 SHCTX "${DF_CLASSES}\.voxl" ""
  ${If} $0 == "${DF_VOXL_PROGID}"
    StrCpy $DF_Assoc_voxl ${BST_CHECKED}
  ${EndIf}
FunctionEnd

!macro DF_CreateAssociationCheckbox EXT PROGID LABEL X Y
  ${NSD_CreateCheckbox} ${X}u ${Y}u 145u 12u "${LABEL}"
  Pop $DF_Checkbox_${EXT}
  ${NSD_SetState} $DF_Checkbox_${EXT} $DF_Assoc_${EXT}
!macroend

!macro DF_ReadAssociationCheckbox EXT PROGID LABEL X Y
  ${NSD_GetState} $DF_Checkbox_${EXT} $DF_Assoc_${EXT}
!macroend

Page custom DF_FileAssociationsPage DF_FileAssociationsLeave

Function DF_FileAssociationsPage
  Call DF_LoadAssociationChoices
  ClearErrors
  ${GetOptions} $CMDLINE "/P" $0
  ${IfNot} ${Errors}
    Abort
  ${EndIf}

  !insertmacro MUI_HEADER_TEXT "File associations" "Choose which files to open with DragonFruit."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}
  ${NSD_CreateLabel} 0 0 100% 22u "Add DragonFruit to Open with for the selected file types. Your existing defaults stay unchanged."
  Pop $0
  !insertmacro DF_AssociationTypes DF_CreateAssociationCheckbox
  ${NSD_CreateLabel} 0 102u 100% 22u "ChiTuBox files require the Chitubox File Import experiment in DragonFruit."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function DF_FileAssociationsLeave
  !insertmacro DF_AssociationTypes DF_ReadAssociationCheckbox
FunctionEnd

!macro DF_RemoveAssociation EXT PROGID EXE
  ReadRegStr $0 SHCTX "${DF_CLASSES}\${PROGID}\shell\open\command" ""
  ${If} $0 == '"$INSTDIR\${EXE}.exe" "%1"'
  ${OrIf} $0 == '$INSTDIR\${EXE}.exe "%1"'
    ; Only undo a default that still points to this installation's ProgID.
    ReadRegStr $0 SHCTX "${DF_CLASSES}\.${EXT}" ""
    ${If} $0 == "${PROGID}"
      ReadRegStr $0 SHCTX "${DF_CLASSES}\.${EXT}" "${PROGID}_backup"
      ${If} $0 == ""
      ${OrIf} $0 == "${PROGID}"
        DeleteRegValue SHCTX "${DF_CLASSES}\.${EXT}" ""
      ${Else}
        WriteRegStr SHCTX "${DF_CLASSES}\.${EXT}" "" $0
      ${EndIf}
    ${EndIf}
    DeleteRegValue SHCTX "${DF_CLASSES}\.${EXT}" "${PROGID}_backup"
    DeleteRegValue SHCTX "${DF_CLASSES}\.${EXT}\OpenWithProgids" "${PROGID}"
    DeleteRegKey /ifempty SHCTX "${DF_CLASSES}\.${EXT}\OpenWithProgids"
    DeleteRegKey /ifempty SHCTX "${DF_CLASSES}\.${EXT}"
    DeleteRegKey SHCTX "${DF_CLASSES}\${PROGID}"
  ${EndIf}
!macroend

!macro DF_ApplyAssociation EXT PROGID LABEL X Y
  ${If} $DF_Assoc_${EXT} == ${BST_CHECKED}
    WriteRegStr SHCTX "${DF_CLASSES}\${PROGID}" "" "${LABEL}"
    WriteRegStr SHCTX "${DF_CLASSES}\${PROGID}\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
    WriteRegStr SHCTX "${DF_CLASSES}\${PROGID}\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
    WriteRegStr SHCTX "${DF_CLASSES}\.${EXT}\OpenWithProgids" "${PROGID}" ""
  ${Else}
    !insertmacro DF_RemoveAssociation ${EXT} "${PROGID}" "${MAINBINARYNAME}"
  ${EndIf}
!macroend

!macro DF_UninstallAssociation EXT PROGID LABEL X Y
  !insertmacro DF_RemoveAssociation ${EXT} "${PROGID}" "${MAINBINARYNAME}"
!macroend
