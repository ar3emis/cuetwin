param(
  [string]$RuntimePath = (Join-Path $PSScriptRoot '..\music-runtime\ACE-Step-1.5'),
  [ValidateSet('acestep-v15-turbo', 'acestep-v15-sft', 'acestep-v15-xl-turbo', 'acestep-v15-xl-sft')]
  [string]$FinalModel = 'acestep-v15-xl-sft'
)
$ErrorActionPreference = 'Stop'
# Run only after the user approves the separate engine and model installation.
$bgmRuntimePath = [IO.Path]::GetFullPath($RuntimePath)
$bgmUv = (Get-Command uv -ErrorAction Stop).Source
$bgmGit = (Get-Command git -ErrorAction Stop).Source
if (-not (Test-Path -LiteralPath $bgmRuntimePath)) {
  New-Item -ItemType Directory -Path (Split-Path $bgmRuntimePath -Parent) -Force | Out-Null
  & $bgmGit clone --depth 1 https://github.com/ace-step/ACE-Step-1.5.git $bgmRuntimePath
  if ($LASTEXITCODE -ne 0) { throw 'ACE-Step source download failed.' }
}
if (-not (Test-Path -LiteralPath (Join-Path $bgmRuntimePath 'acestep\api_server.py'))) { throw 'Target folder is not ACE-Step 1.5.' }
Push-Location -LiteralPath $bgmRuntimePath
try {
  & $bgmUv sync --python 3.11
  if ($LASTEXITCODE -ne 0) { throw 'ACE-Step environment installation failed.' }
  & $bgmUv run acestep-download
  if ($LASTEXITCODE -ne 0) { throw 'Core music model download failed.' }
  if ($FinalModel -ne 'acestep-v15-turbo') {
    & (Join-Path $bgmRuntimePath '.venv\Scripts\python.exe') (Join-Path $PSScriptRoot 'check-smart-music-models.py') (Join-Path $bgmRuntimePath 'checkpoints') $FinalModel | Out-Null
    if ($LASTEXITCODE -ne 0) {
      & $bgmUv run acestep-download --model $FinalModel --force
      if ($LASTEXITCODE -ne 0) { throw 'Final-quality music model download failed.' }
    }
  }
  & (Join-Path $bgmRuntimePath '.venv\Scripts\python.exe') -c 'from acestep.model_downloader import check_main_model_exists; assert check_main_model_exists(), "Incomplete core model download"'
  if ($LASTEXITCODE -ne 0) { throw 'Core model validation failed.' }
  & (Join-Path $bgmRuntimePath '.venv\Scripts\python.exe') (Join-Path $PSScriptRoot 'check-smart-music-models.py') (Join-Path $bgmRuntimePath 'checkpoints') 'acestep-v15-turbo' 'vae' 'Qwen3-Embedding-0.6B' 'acestep-5Hz-lm-1.7B' $FinalModel
  if ($LASTEXITCODE -ne 0) { throw 'Music model shards are incomplete.' }
} finally { Pop-Location }
Write-Output "Installed ACE-Step at $bgmRuntimePath. Locate this folder in CueTwin Music, then start the engine."
