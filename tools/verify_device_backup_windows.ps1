param([Parameter(Mandatory=$true)][string]$Archive)
# Read-only internal checksum inspection. Windows PowerShell 5.1 / .NET.
# No extraction, network, execution-policy changes or source-device access.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Require($condition,[string]$message) {
    if (-not $condition) { throw $message }
}
function Hash-Bytes([byte[]]$bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Read-Small($entry) {
    # Only JSON / CSV / notice is buffered, never photo or drawing bytes.
    Require ($entry.Length -le 268435456) 'Metadata too large for this verifier; not verified'
    $stream = $entry.Open()
    $mem = New-Object IO.MemoryStream
    try {
        $stream.CopyTo($mem)
        Require ($mem.Length -eq $entry.Length) 'Metadata length mismatch'
        return ,($mem.ToArray())
    } finally { $stream.Dispose(); $mem.Dispose() }
}
function Parse-Json([byte[]]$bytes) {
    $utf8 = New-Object Text.UTF8Encoding($false,$true)
    return ,(ConvertFrom-Json -InputObject ($utf8.GetString($bytes)))
}
function Check-Binary($node) {
    if ($null -eq $node) { return }
    if ($node -is [array]) {
        foreach ($item in $node) { Check-Binary $item }
        return
    }
    if ($node -isnot [System.Management.Automation.PSCustomObject]) { return }
    if (@('blob','file','binary') -ccontains $node.tag) {
        $data=$node.data
        Require ($null -ne $data -and $data.path -is [string] -and $entries.ContainsKey($data.path)) 'Missing binary'
        Require ($used.Add($data.path) -and $expected.Add($data.path)) 'Repeated binary path'
        $entry=$entries[$data.path]
        Require ($entry.Length -eq $data.size -and $data.sha256 -cmatch '^[0-9a-f]{64}$') 'Binary metadata mismatch'
        $sha=[Security.Cryptography.SHA256]::Create()
        $stream=$entry.Open()
        try {
            $buffer=New-Object byte[] 1048576
            [long]$length=0
            while (($n=$stream.Read($buffer,0,$buffer.Length)) -gt 0) {
                [void]$sha.TransformBlock($buffer,0,$n,$buffer,0)
                $length+=$n
            }
            [void]$sha.TransformFinalBlock($buffer,0,0)
            $hash=[BitConverter]::ToString($sha.Hash).Replace('-','').ToLowerInvariant()
            Require ($length -eq $data.size -and $hash -ceq $data.sha256) 'Binary SHA-256 mismatch'
        } finally { $stream.Dispose(); $sha.Dispose() }
    }
    foreach ($p in $node.PSObject.Properties) { Check-Binary $p.Value }
}
$zip=$null
try {
    $file=Get-Item -LiteralPath $Archive
    Require (-not $file.PSIsContainer) 'Select a ZIP file'
    $zip=[IO.Compression.ZipFile]::OpenRead($file.FullName)
    $entries=New-Object 'System.Collections.Generic.Dictionary[string,object]' ([StringComparer]::Ordinal)
    $expected=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $used=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    foreach ($e in $zip.Entries) {
        $name=$e.FullName
        Require ($name -and $name -notmatch '(^/|\\|:|(^|/)\.\.?(/|$)|/$)' -and -not $entries.ContainsKey($name)) 'Unsafe or duplicate entry name'
        $entries.Add($name,$e)
    }
    Require ($entries.ContainsKey('manifest.json')) 'Missing manifest'
    $manifest=Parse-Json (Read-Small $entries['manifest.json'])
    Require ($manifest.format -ceq 'sentlog-device-raw-backup' -and $manifest.version -eq 1) 'Unknown format'
    foreach ($flag in @('resetAllowed','restorationVerified','crossDatabaseAtomic')) {
        Require ($manifest.$flag -is [bool] -and -not $manifest.$flag) 'Unsafe manifest flag'
    }
    $notice='必ず読んでください.txt'
    $csv='コメント・損傷一覧.csv'
    Require ($entries.ContainsKey($notice)) 'Missing safety notice'
    [void](Read-Small $entries[$notice])
    [void]$expected.Add('manifest.json')
    [void]$expected.Add($notice)
    Require ($null -ne $manifest.databases -and @($manifest.databases).Count -gt 0) 'Missing database inventory'
    [long]$records=0
    [long]$stores=0
    foreach ($db in $manifest.databases) {
        if (-not $db.present) { continue }
        foreach ($store in $db.stores) {
            $stores++
            Require ($null -ne $store.recordSha256 -and @($store.recordSha256).Count -eq $store.records) 'Record inventory count mismatch'
            Require ($store.keysStable -is [bool] -and $store.keysStable) 'Unstable source inventory'
            $before=$used.Count
            foreach ($row in $store.recordSha256) {
                Require ($row.path -is [string] -and $entries.ContainsKey($row.path) -and $expected.Add($row.path)) 'Missing or repeated record'
                $bytes=Read-Small $entries[$row.path]
                Require ((Hash-Bytes $bytes) -ceq $row.sha256) 'Record SHA-256 mismatch'
                $record=Parse-Json $bytes
                Require ($null -ne $record.PSObject.Properties['key'] -and $null -ne $record.PSObject.Properties['value']) 'Missing record key/value'
                Check-Binary $record
                $records++
            }
            Require (($used.Count-$before) -eq $store.files) 'Binary inventory count mismatch'
        }
    }
    if ($entries.ContainsKey('local-storage.json')) {
        $bytes=Read-Small $entries['local-storage.json']
        Require ($manifest.localStorage.path -ceq 'local-storage.json' -and (Hash-Bytes $bytes) -ceq $manifest.localStorage.sha256) 'Local metadata SHA-256 mismatch'
        $local=Parse-Json $bytes
        $keys=@($manifest.localStorage.includedKeys)
        Require ($local -is [array] -and $local.Count -eq $keys.Count) 'Local metadata count mismatch'
        for ($i=0;$i -lt $keys.Count;$i++) {
            Require ($local[$i].key -ceq $keys[$i] -and $keys[$i] -cnotmatch 'Session|Token') 'Local metadata keys mismatch'
        }
        Require ($expected.Add('local-storage.json')) 'Repeated local metadata'
    } elseif (@($manifest.localStorage.includedKeys | Where-Object { $null -ne $_ }).Count -gt 0) { throw 'Missing local metadata' }
    if ($null -ne $manifest.commentsCSV) {
        Require ($manifest.commentsCSV.path -ceq $csv -and $entries.ContainsKey($csv)) 'Missing comments CSV'
        $bytes=Read-Small $entries[$csv]
        Require ($bytes.Length -ge 3 -and $bytes[0] -eq 239 -and $bytes[1] -eq 187 -and $bytes[2] -eq 191 -and (Hash-Bytes $bytes) -ceq $manifest.commentsCSV.sha256) 'CSV BOM or SHA-256 mismatch'
        Require ($expected.Add($csv)) 'Repeated CSV'
    }
    Require ($records -gt 0 -and $expected.SetEquals($entries.Keys)) 'Empty records or unexpected ZIP entries'
    # ZipArchive does not independently expose/check every stored CRC on all
    # .NET versions. This result is SHA-256 of listed payload, NOT a CRC audit.
    [ordered]@{
        listed_payload_sha256_valid=$true
        crc_audit_complete=$false
        source_snapshot_complete=$false
        restoration_verified=$false
        safe_to_reset_device=$false
        archive_bytes=$file.Length
        databases=@($manifest.databases).Count
        stores=$stores
        records=$records
        binary_files=$used.Count
        comments_csv_present=$expected.Contains($csv)
        database_discovery_complete=$manifest.databaseDiscoveryComplete
    } | ConvertTo-Json
} catch {
    [Console]::Error.WriteLine('NOT VERIFIED: '+$_.Exception.Message)
    exit 1
} finally {
    if ($null -ne $zip) { $zip.Dispose() }
}
