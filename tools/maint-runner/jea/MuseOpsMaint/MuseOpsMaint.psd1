@{
  RootModule        = 'MuseOpsMaint.psm1'
  ModuleVersion     = '1.0.0'
  GUID              = '6f0e2a3c-5b7d-4c1e-9a8f-1d2b3c4d5e6f'
  Author            = 'MuseOps'
  Description       = 'MuseOps maintenance endpoint: named, approval-checked maintenance functions for the JEA endpoint MuseOps.Maint.'
  PowerShellVersion = '5.1'
  FunctionsToExport = @('Start-ApprovedJob', 'Stop-ApprovedJob', 'Install-WorkerRelease', 'Restart-WorkerTask', 'Register-ApprovedTask', 'Get-MaintEndpointStatus', 'Enable-MaintEndpointTestMode')
  CmdletsToExport   = @()
  VariablesToExport = @()
  AliasesToExport   = @()
}
