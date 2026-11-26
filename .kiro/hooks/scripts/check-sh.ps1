# Kiro PostFileSave 훅: 에이전트가 저장한 .sh 파일 문법 검사 (Windows PowerShell 5.1 이상)
# - bash가 없으면 경고만 하고 통과(exit 0) → 노트북 환경 차이로 작업이 막히지 않게 함
# - 문법 오류면 exit 1 → Kiro가 stderr를 에이전트에 전달해 고치게 함 (차단은 아님)
# - 저장된 파일 경로를 STDIN JSON에서 찾고, 못 찾으면 git이 변경으로 보는 .sh 전체를 검사함
$ErrorActionPreference = 'Continue'   # 네이티브 명령의 stderr를 종료 오류로 취급하지 않게 함
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8   # 한글 메시지가 깨지지 않게 UTF-8로 출력
$root = (Get-Location).Path

function Find-ShPaths($node) {
  $found = @()
  if ($null -eq $node) { return $found }
  if ($node -is [string]) { if ($node -match '\.sh$') { $found += $node }; return $found }
  if ($node -is [System.Collections.IEnumerable] -and -not ($node -is [string])) {
    foreach ($x in $node) { $found += Find-ShPaths $x }; return $found
  }
  foreach ($p in $node.PSObject.Properties) { $found += Find-ShPaths $p.Value }
  return $found
}

$files = @()
try {
  $raw = [Console]::In.ReadToEnd()
  if ($raw.Trim()) { $files = Find-ShPaths ($raw | ConvertFrom-Json) }
} catch { }
if (-not $files -and (Get-Command git -ErrorAction SilentlyContinue)) {
  $files = @(git -C $root status --porcelain --untracked-files=all 2>$null |
    ForEach-Object { $_.Substring(3).Trim('"') } | Where-Object { $_ -match '\.sh$' })
}
$files = @($files | Sort-Object -Unique | Where-Object { (Test-Path -LiteralPath (Join-Path $root $_) -PathType Leaf) -or (Test-Path -LiteralPath $_ -PathType Leaf) })
if (-not $files) { Write-Output "check-sh: 검사할 .sh 없음"; exit 0 }

# Git for Windows의 bash를 우선 사용. System32\bash.exe(WSL 실행기)는 경로 체계가 달라 쓰지 않음
$bash = $null
foreach ($c in @("$env:ProgramFiles\Git\bin\bash.exe", "${env:ProgramFiles(x86)}\Git\bin\bash.exe", "$env:LOCALAPPDATA\Programs\Git\bin\bash.exe")) {
  if ($c -and (Test-Path $c)) { $bash = Get-Item $c; break }
}
if (-not $bash) {
  $cand = Get-Command bash -ErrorAction SilentlyContinue
  if ($cand -and $cand.Source -notmatch '\\System32\\bash\.exe$') { $bash = $cand }
}
if (-not $bash) { Write-Output "check-sh: bash 없음 → 문법 검사 건너뜀 (Git for Windows 설치 시 자동 검사). 대상: $($files -join ', ')"; exit 0 }
$bashPath = if ($bash.Source) { $bash.Source } else { $bash.FullName }
$shellcheck = Get-Command shellcheck -ErrorAction SilentlyContinue

$fail = 0
foreach ($f in $files) {
  $path = if (Test-Path -LiteralPath $f -PathType Leaf) { $f } else { Join-Path $root $f }
  $out = & $bashPath -n $path 2>&1
  if ($LASTEXITCODE -ne 0) { $fail = 1; [Console]::Error.WriteLine("bash -n 실패: $f`n$($out -join "`n")") }
  else { Write-Output "bash -n OK: $f" }
  if ($shellcheck) {
    $sc = & $shellcheck.Source -S warning $path 2>&1
    if ($LASTEXITCODE -ne 0) { Write-Output "shellcheck 경고: $f`n$($sc -join "`n")" }
  }
}
exit $fail
