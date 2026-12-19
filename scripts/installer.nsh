!ifndef nsProcess::FindProcess
  !include "nsProcess.nsh"
!endif

!macro closeRunningApp
  ${nsProcess::CloseProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    Sleep 800
  ${EndIf}

  ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
  ${If} $R0 == 0
    ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $R1
    Sleep 500
  ${EndIf}

  StrCpy $R2 0
  ${DoWhile} $R2 < 3
    ${nsProcess::FindProcess} "${APP_EXECUTABLE_FILENAME}" $R0
    ${If} $R0 != 0
      ${ExitDo}
    ${EndIf}
    ${nsProcess::KillProcess} "${APP_EXECUTABLE_FILENAME}" $R1
    Sleep 500
    IntOp $R2 $R2 + 1
  ${Loop}
!macroend

!macro customInit
  !insertmacro closeRunningApp
!macroend

!macro customCheckAppRunning
  !insertmacro closeRunningApp
!macroend
