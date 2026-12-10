!macro customInstall
  ; Resolve the invoking user's LocalAppData even under perMachine (SetShellVarContext all -> ProgramData)
  SetShellVarContext current
  StrCpy $R1 "$LOCALAPPDATA\ML-PoolOps\bin\node-daemon.exe"
  SetShellVarContext all

  ; Clean up legacy blanket all-ports rule and previous scoped rules before creating least-privilege rules
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mintlayer node-daemon (P2P In)"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion HTTPS (TCP 3001)"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)"' $0

  ; Scoped strictly to Mintlayer P2P TCP 3031 on Private/Domain networks (no Public profile, no all-ports rule)
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mintlayer node-daemon (P2P In)" dir=in action=allow protocol=TCP localport=3031 program="$R1" enable=yes profile=private,domain' $0
  ; Scoped strictly to Mobile Companion HTTPS TLS 1.3 port TCP 3001 on Private/Domain networks
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mobile Companion HTTPS (TCP 3001)" dir=in action=allow protocol=TCP localport=3001 program="$INSTDIR\ML-PoolOps.exe" enable=yes profile=private,domain' $0
  ; Scoped strictly to Mobile Companion LAN Discovery UDP 41235 on Private/Domain networks
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)" dir=in action=allow protocol=UDP localport=41235 program="$INSTDIR\ML-PoolOps.exe" enable=yes profile=private,domain' $0
!macroend

!macro customUnInstall
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mintlayer node-daemon (P2P In)"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion HTTPS (TCP 3001)"' $0
  ExecWait '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="ML-PoolOps - Mobile Companion LAN Discovery (UDP 41235)"' $0
!macroend
