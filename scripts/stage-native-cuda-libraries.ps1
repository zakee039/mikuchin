# Complete the private SM86 Windows engine deployment with its imported cuBLAS libraries.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$runtime = Join-Path (Split-Path $PSScriptRoot -Parent) 'runtime'
$engine = Join-Path $runtime 'polystrata-v0.2.20-poly.12/prebuilt'
if (-not (Test-Path -LiteralPath (Join-Path $engine 'strata-poly.exe') -PathType Leaf)) {
    throw 'Install the pinned Windows SM86 engine before staging its CUDA libraries.'
}
foreach ($name in @('cublas64_13.dll', 'cublasLt64_13.dll')) {
    $source = Get-Item -LiteralPath (Join-Path $runtime "cuda/bin/$name")
    $dest = Join-Path $engine $name
    if (-not (Test-Path -LiteralPath $dest)) {
        # Both directories live on the same runtime volume. Never replace an installed DLL.
        New-Item -ItemType HardLink -Path $dest -Target $source.FullName | Out-Null
    }
    if ((Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $source.FullName).Hash) {
        throw "Installed $name differs from the runtime copy."
    }
    Write-Output "Verified $name"
}
