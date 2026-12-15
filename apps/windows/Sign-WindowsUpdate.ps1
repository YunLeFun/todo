#requires -Version 7.4
param(
    [Parameter(Mandatory)][ValidatePattern('^windows-v\d+\.\d+\.\d+(\.\d+)?$')][string]$Tag,
    [Parameter(Mandatory)][string]$AssetDirectory
)
$ErrorActionPreference = 'Stop'
$directory = (Resolve-Path -LiteralPath $AssetDirectory).Path
$checksums = Get-Content -LiteralPath (Join-Path $directory 'SHA256SUMS-windows.txt')
$public = (Get-Content -Raw -LiteralPath "$PSScriptRoot/YunTodo.update-key").Trim()
$keyPath = Join-Path $env:LOCALAPPDATA 'YunLeFun/TodoRelease/windows-update.pk8.dpapi'
$rsa = [Security.Cryptography.RSA]::Create()
$private = [Security.Cryptography.ProtectedData]::Unprotect(
    [IO.File]::ReadAllBytes($keyPath), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
try {
    $rsa.ImportPkcs8PrivateKey($private, [ref]$null)
    if ([Convert]::ToBase64String($rsa.ExportSubjectPublicKeyInfo()) -cne $public) {
        throw 'Signing key does not match the pinned public key.'
    }
    $version = [version]($Tag.Substring(9) + $(if ($Tag.Split('.').Count -eq 3) { '.0' }))
    $assets = foreach ($arch in 'x64', 'arm64') {
        $name = "yuntodo-windows-$arch.zip"
        $path = Join-Path $directory $name
        $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant()
        if ("$hash  $name" -cnotin $checksums) { throw "Checksum mismatch for $name" }
        $archive = [IO.Compression.ZipFile]::OpenRead($path)
        try {
            foreach ($entry in 'YunTodo.exe','YunTodo.dll','YunTodo.Updater.exe','YunTodo.Updater.dll','YunTodo.files','YunTodo.update-key') {
                if (!$archive.GetEntry($entry)) { throw "Missing $entry in $name" }
            }
            $reader = [IO.StreamReader]::new($archive.GetEntry('YunTodo.update-key').Open())
            try { if ($reader.ReadToEnd().Trim() -cne $public) { throw "Bad key in $name" } }
            finally { $reader.Dispose() }
            $dll = [IO.Path]::GetTempFileName()
            try {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry('YunTodo.dll'), $dll, $true)
                if ([Reflection.AssemblyName]::GetAssemblyName($dll).Version -ne $version) { throw "Bad version in $name" }
            } finally { Remove-Item -LiteralPath $dll }
        } finally { $archive.Dispose() }
        $message = [Text.Encoding]::UTF8.GetBytes("$Tag`n$name`nsha256:$hash")
        $signature = $rsa.SignData($message, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pss)
        [ordered]@{ name = $name; digest = "sha256:$hash"; signature = [Convert]::ToBase64String($signature) }
    }
    $index = [ordered]@{ tag_name = $Tag; draft = $false; prerelease = $false; assets = $assets }
    $json = ConvertTo-Json -InputObject @($index) -Depth 5
    [IO.File]::WriteAllText("$PSScriptRoot/updates.json", $json.ReplaceLineEndings("`n") + "`n")
} finally {
    [Array]::Clear($private)
    $rsa.Dispose()
}
