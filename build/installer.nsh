!macro customInstall
  ; Resolve the invoking user's LocalAppData even under perMachine elevation (SetShellVarContext all -> ProgramData).
  ; Note: Under same-user UAC consent, SetShellVarContext current resolves to the operator's %LOCALAPPDATA%.
  ; Under over-the-shoulder UAC (separate Administrator credentials), $LOCALAPPDATA resolves to the elevated
  ; Admin profile; ml-poolops-watchdog.ps1 and Staking Safeguards verify/reconcile the program path once
  ; Mintlayer Core binaries are installed under the operator's %LOCALAPPDATA%\ML-PoolOps\bin\.
  SetShellVarContext current
  StrCpy $R1 "$LOCALAPPDATA\ML-PoolOps\bin\node-daemon.exe"

  ; Remove orphaned pre-v1.4.8 per-user Start Menu / Desktop shortcuts that share
  ; AppUserModelID (org.mintlayer.poolops) and point to a removed per-user install path;
  ; otherwise Windows 11 Taskbar resolves the stale per-user .lnk first and shows a white-paper icon.
  ${If} ${FileExists} "$SMPROGRAMS\ML-PoolOps.lnk"
    WinShell::UninstShortcut "$SMPROGRAMS\ML-PoolOps.lnk"
    Delete "$SMPROGRAMS\ML-PoolOps.lnk"
  ${EndIf}
  ${If} ${FileExists} "$SMPROGRAMS\Mintlayer\ML-PoolOps.lnk"
    WinShell::UninstShortcut "$SMPROGRAMS\Mintlayer\ML-PoolOps.lnk"
    Delete "$SMPROGRAMS\Mintlayer\ML-PoolOps.lnk"
  ${EndIf}
  RMDir "$SMPROGRAMS\Mintlayer"
  ${If} ${FileExists} "$DESKTOP\ML-PoolOps.lnk"
    WinShell::UninstShortcut "$DESKTOP\ML-PoolOps.lnk"
    Delete "$DESKTOP\ML-PoolOps.lnk"
  ${EndIf}
  ClearErrors
  SetShellVarContext all

  DetailPrint "Configuring ML-PoolOps least-privilege Windows Firewall rules (node-daemon path: $R1)..."

  ; Clean up legacy blanket all-ports rule and previous scoped rules before creating least-privilege rules
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mintlayer node-daemon (P2P In)"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion HTTPS (TCP 3001)"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)"' $0

  ; Scoped strictly to Mintlayer P2P TCP 3031 on Private/Domain networks (no Public profile, no all-ports rule)
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mintlayer node-daemon (P2P In)" dir=in action=allow protocol=TCP localport=3031 program="$R1" enable=yes profile=private,domain' $0
  IntCmp $0 0 +2
    DetailPrint "Warning: Windows Firewall rule registration for Mintlayer node-daemon (TCP 3031) exited with code $0."

  ; Scoped strictly to Mobile Companion HTTPS TLS 1.3 fallback port range TCP 3001-3029 (excluding Core 3030/3031/3034)
  ; on Private/Domain networks & private/Tailscale/IPv6 ULA+link-local subnets (L9)
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mobile Companion HTTPS (TCP 3001)" dir=in action=allow protocol=TCP localport=3001-3029 program="$INSTDIR\ML-PoolOps.exe" enable=yes profile=private,domain remoteip=localsubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7,fe80::/10' $0
  IntCmp $0 0 +2
    DetailPrint "Warning: Windows Firewall rule registration for Mobile Companion HTTPS (TCP 3001-3029) exited with code $0."

  ; Scoped strictly to Mobile Companion LAN Discovery UDP 41235 on Private/Domain networks & private/Tailscale/IPv6 subnets
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)" dir=in action=allow protocol=UDP localport=41235 program="$INSTDIR\ML-PoolOps.exe" enable=yes profile=private,domain remoteip=localsubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7,fe80::/10' $0
  IntCmp $0 0 +2
    DetailPrint "Warning: Windows Firewall rule registration for Mobile Companion LAN Discovery (UDP 41235) exited with code $0."

  ; Flush Windows Shell icon cache so Explorer, Start Menu, and Taskbar immediately pick up the refreshed icon
  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  ; Remove any orphaned Windows sign-in auto-start entries written by Electron app.setLoginItemSettings (M7)
  ; and any legacy pre-v1.4.8 per-user Start Menu / Desktop shortcuts
  SetShellVarContext current
  ClearErrors
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ML-PoolOps"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.ML-PoolOps"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.org.mintlayer.poolops"
  ; L9: Also clean Run keys across all loaded user hives under HKU so over-the-shoulder UAC uninstall
  ; removes the standard user's login auto-start entry even when elevated under a separate Admin account.
  Push $R2
  Push $R3
  ClearErrors
  StrCpy $R2 0
  loop_hku_run_cleanup:
    EnumRegKey $R3 HKU "" $R2
    StrCmp $R3 "" done_hku_run_cleanup
    DeleteRegValue HKU "$R3\Software\Microsoft\Windows\CurrentVersion\Run" "ML-PoolOps"
    DeleteRegValue HKU "$R3\Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.ML-PoolOps"
    DeleteRegValue HKU "$R3\Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.org.mintlayer.poolops"
    IntOp $R2 $R2 + 1
    Goto loop_hku_run_cleanup
  done_hku_run_cleanup:
  Pop $R3
  Pop $R2
  ${If} ${FileExists} "$SMPROGRAMS\ML-PoolOps.lnk"
    WinShell::UninstShortcut "$SMPROGRAMS\ML-PoolOps.lnk"
    Delete "$SMPROGRAMS\ML-PoolOps.lnk"
  ${EndIf}
  ${If} ${FileExists} "$SMPROGRAMS\Mintlayer\ML-PoolOps.lnk"
    WinShell::UninstShortcut "$SMPROGRAMS\Mintlayer\ML-PoolOps.lnk"
    Delete "$SMPROGRAMS\Mintlayer\ML-PoolOps.lnk"
  ${EndIf}
  RMDir "$SMPROGRAMS\Mintlayer"
  ${If} ${FileExists} "$DESKTOP\ML-PoolOps.lnk"
    WinShell::UninstShortcut "$DESKTOP\ML-PoolOps.lnk"
    Delete "$DESKTOP\ML-PoolOps.lnk"
  ${EndIf}
  ClearErrors
  SetShellVarContext all

  ; Clean up all ML-PoolOps firewall rules and log non-zero exit codes
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mintlayer node-daemon (P2P In)"' $0
  IntCmp $0 0 +2
    DetailPrint "Note: Firewall rule removal for Mintlayer node-daemon (TCP 3031) returned exit code $0."
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion HTTPS (TCP 3001)"' $0
  IntCmp $0 0 +2
    DetailPrint "Note: Firewall rule removal for Mobile Companion HTTPS (TCP 3001) returned exit code $0."
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)"' $0
  IntCmp $0 0 +2
    DetailPrint "Note: Firewall rule removal for Mobile Companion LAN Discovery (UDP 41235) returned exit code $0."

  System::Call 'Shell32::SHChangeNotify(i 0x8000000, i 0, i 0, i 0)'
!macroend
