!macro customInstall
  DetailPrint "Preparing your voice and ElevenLabs settings..."
  ExecWait '"$INSTDIR\CueTwin.exe" --cuetwin-personal-setup' $0
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "CueTwin installed, but personal setup did not finish. Run CueTwin Personal Setup from the Start menu to retry."
  ${EndIf}
  CreateShortCut "$SMPROGRAMS\CueTwin Personal Setup.lnk" "$INSTDIR\CueTwin.exe" "--cuetwin-personal-setup" "$INSTDIR\CueTwin.exe" 0
!macroend
