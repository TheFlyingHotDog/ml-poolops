!macro customInstall
  ; Resolve the invoking user's LocalAppData even under perMachine elevation (SetShellVarContext all -> ProgramData).
  ; Note: Under same-user UAC consent, SetShellVarContext current resolves to the operator's %LOCALAPPDATA%.
  ; Under over-the-shoulder UAC (separate Administrator credentials), $LOCALAPPDATA resolves to the elevated
  ; Admin profile; ml-poolops-watchdog.ps1 and Staking Safeguards verify/reconcile the program path once
  ; Mintlayer Core binaries are installed under the operator's %LOCALAPPDATA%\ML-PoolOps\bin\.
  SetShellVarContext current
  StrCpy $R1 "$LOCALAPPDATA\ML-PoolOps\bin\node-daemon.exe"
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

  ; Scoped strictly to Mobile Companion HTTPS TLS 1.3 port TCP 3001 on Private/Domain networks & private/Tailscale subnets
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mobile Companion HTTPS (TCP 3001)" dir=in action=allow protocol=TCP localport=3001 program="$INSTDIR\ML-PoolOps.exe" enable=yes profile=private,domain remoteip=localsubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10' $0
  IntCmp $0 0 +2
    DetailPrint "Warning: Windows Firewall rule registration for Mobile Companion HTTPS (TCP 3001) exited with code $0."

  ; Scoped strictly to Mobile Companion LAN Discovery UDP 41235 on Private/Domain networks & private/Tailscale subnets
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)" dir=in action=allow protocol=UDP localport=41235 program="$INSTDIR\ML-PoolOps.exe" enable=yes profile=private,domain remoteip=localsubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10' $0
  IntCmp $0 0 +2
    DetailPrint "Warning: Windows Firewall rule registration for Mobile Companion LAN Discovery (UDP 41235) exited with code $0."
!macroend

!macro customUnInstall
  ; Remove any orphaned Windows sign-in auto-start entries written by Electron app.setLoginItemSettings (M7)
  SetShellVarContext current
  ClearErrors
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ML-PoolOps"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.ML-PoolOps"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "electron.app.org.mintlayer.poolops"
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
!macroend
