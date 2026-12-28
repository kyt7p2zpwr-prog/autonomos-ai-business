$ErrorActionPreference = "Stop"

$apiUrl = "https://jarvis-ai-agent-gateway.onrender.com"
$ollamaUrl = "http://127.0.0.1:11434"
$model = "qwen2.5:3b"

Write-Host ""
Write-Host "JARVIS yerel AI iscisini baslatiyor..." -ForegroundColor Cyan
Write-Host "Bu bilgisayar acik ve internete bagli kaldigi surece kuyruktaki analiz gorevlerini isler."
Write-Host "Bu isci para harcamaz, disariya mesaj gondermez ve sozlesme imzalamaz."
Write-Host ""

$secureToken = Read-Host "Render servisindeki AI_WORKER_TOKEN degerini girin" -AsSecureString
if ($secureToken.Length -lt 32) {
    throw "AI_WORKER_TOKEN en az 32 karakter olmalidir."
}

$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
    $env:AI_WORKER_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
    $secureToken.Dispose()
}

$env:JARVIS_API_URL = $apiUrl
$env:OLLAMA_BASE_URL = $ollamaUrl
$env:OLLAMA_MODEL = $model
$env:JARVIS_WORKER_ID = "windows-local-01"
$env:JARVIS_POLL_MS = "4000"

try {
    $health = Invoke-RestMethod -Uri "$apiUrl/api/health" -TimeoutSec 20
    if (-not $health.ok) { throw "JARVIS gateway saglik kontrolu basarisiz." }
    if (-not $health.localWorkerConfigured) {
        throw "Render tarafinda AI_WORKER_TOKEN henuz yapilandirilmamis. Gateway ayari tamamlanmadan isci baslatilamaz."
    }

    $tags = Invoke-RestMethod -Uri "$ollamaUrl/api/tags" -TimeoutSec 10
    $installed = @($tags.models | ForEach-Object { $_.name })
    if ($installed -notcontains $model -and $installed -notcontains ($model + ":latest")) {
        throw "Ollama modeli '$model' bu bilgisayarda kurulu degil. Once 'ollama pull $model' komutunu calistirin."
    }

    Write-Host "Gateway ve Ollama kontrolleri basarili." -ForegroundColor Green
    Write-Host "Isci calisiyor. Durdurmak icin Ctrl+C basin." -ForegroundColor Green
    node (Join-Path $PSScriptRoot "local-ollama-worker.mjs")
}
finally {
    Remove-Item Env:AI_WORKER_TOKEN -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_API_URL -ErrorAction SilentlyContinue
    Remove-Item Env:OLLAMA_BASE_URL -ErrorAction SilentlyContinue
    Remove-Item Env:OLLAMA_MODEL -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_WORKER_ID -ErrorAction SilentlyContinue
    Remove-Item Env:JARVIS_POLL_MS -ErrorAction SilentlyContinue
}
