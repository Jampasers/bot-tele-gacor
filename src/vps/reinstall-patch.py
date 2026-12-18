#!/usr/bin/env python3
import sys

if len(sys.argv) != 2:
    raise SystemExit("usage: reinstall-patch.py <trans.sh>")

trans_path = sys.argv[1]

with open(trans_path, "r", encoding="utf-8") as f:
    data = f.read()

# Generalized/OOBE images: use LocalGPO startup in addition to SetupComplete.
old_state = '''    if [ "$image_state" = IMAGE_STATE_COMPLETE ]; then
        use_gpo=true
    else
        use_gpo=false
    fi'''
if old_state not in data:
    raise SystemExit("Windows modify_windows image-state marker changed; refusing an unsafe RDP startup patch")
data = data.replace(old_state, '''    # Danka: run a LocalGPO startup launcher for generalized/OOBE images.
    # SetupComplete is not guaranteed to execute when restoring a generalized disk image.
    use_gpo=true''', 1)

boot_wim_marker = "    # 挂载 boot.wim\n"
if boot_wim_marker not in data:
    raise SystemExit("boot.wim marker not found")

# Danka: patch the actual Autounattend.xml consumed by Windows Setup.
boot_oobe = r'''
    _danka_autounattend=/tmp/autounattend.xml
    if [ ! -f "$_danka_autounattend" ]; then
        error_and_exit "Danka OOBE patch: /tmp/autounattend.xml was not found."
    fi
    # trans.sh runs in the minimal Alpine initrd; Python may not be installed yet.
    if ! command -v python3 >/dev/null 2>&1; then
        apk add python3
    fi
    command -v python3 >/dev/null 2>&1 || error_and_exit "Danka OOBE patch requires python3 in the installer initrd."
    python3 - "$_danka_autounattend" "$arch" <<'EOF_DANKA_BOOT_OOBE'
import sys
import xml.etree.ElementTree as ET

path, architecture = sys.argv[1], sys.argv[2]
namespace = "urn:schemas-microsoft-com:unattend"
ET.register_namespace("", namespace)

if architecture not in ("amd64", "x86", "arm64"):
    raise SystemExit("Danka OOBE patch: invalid Windows processor architecture: %r" % architecture)

def tag(name):
    return "{%s}%s" % (namespace, name)

root = ET.parse(path).getroot()
if root.tag != tag("unattend"):
    raise SystemExit("Danka OOBE patch: unexpected Autounattend.xml root")

def get_settings(pass_name):
    for node in root.findall(tag("settings")):
        if node.get("pass") == pass_name:
            return node
    return ET.SubElement(root, tag("settings"), {"pass": pass_name})

def get_component(settings, name, arch):
    for node in settings.findall(tag("component")):
        if node.get("name") == name and node.get("processorArchitecture") == arch:
            return node
    return ET.SubElement(settings, tag("component"), {
        "name": name,
        "processorArchitecture": arch,
        "publicKeyToken": "31bf3856ad364e35",
        "language": "neutral",
        "versionScope": "nonSxS",
    })

def set_value(parent, name, value):
    for child in list(parent):
        if child.tag == tag(name):
            parent.remove(child)
    ET.SubElement(parent, tag(name)).text = value

def remove_value(parent, name):
    for child in list(parent):
        if child.tag == tag(name):
            parent.remove(child)

def assert_value(parent, name, expected):
    child = parent.find(tag(name))
    if child is None or (child.text or "").strip() != expected:
        raise SystemExit("Danka OOBE patch: verification failed for %s; expected %s" % (name, expected))

winpe = get_settings("windowsPE")
international_winpe = get_component(winpe, "Microsoft-Windows-International-Core-WinPE", architecture)
setup_ui = international_winpe.find(tag("SetupUILanguage"))
if setup_ui is None:
    setup_ui = ET.Element(tag("SetupUILanguage"))
else:
    international_winpe.remove(setup_ui)
international_winpe.insert(0, setup_ui)
set_value(setup_ui, "UILanguage", "en-US")
set_value(setup_ui, "WillShowUI", "Never")
set_value(international_winpe, "InputLocale", "0409:00000409")
set_value(international_winpe, "SystemLocale", "en-US")
set_value(international_winpe, "UILanguage", "en-US")
set_value(international_winpe, "UILanguageFallback", "en-US")
set_value(international_winpe, "UserLocale", "id-ID")

specialize = get_settings("specialize")
international_specialize = get_component(specialize, "Microsoft-Windows-International-Core", architecture)
set_value(international_specialize, "InputLocale", "0409:00000409")
set_value(international_specialize, "SystemLocale", "en-US")
set_value(international_specialize, "UILanguage", "en-US")
set_value(international_specialize, "UILanguageFallback", "en-US")
set_value(international_specialize, "UserLocale", "id-ID")

oobe_system = get_settings("oobeSystem")
international = get_component(oobe_system, "Microsoft-Windows-International-Core", architecture)
set_value(international, "InputLocale", "0409:00000409")
set_value(international, "SystemLocale", "en-US")
set_value(international, "UILanguage", "en-US")
set_value(international, "UILanguageFallback", "en-US")
set_value(international, "UserLocale", "id-ID")

shell = get_component(oobe_system, "Microsoft-Windows-Shell-Setup", architecture)
oobe = shell.find(tag("OOBE"))
if oobe is None:
    oobe = ET.SubElement(shell, tag("OOBE"))
for name in ("HideEULAPage", "HideLocalAccountScreen", "HideWirelessSetupInOOBE", "HideOEMRegistrationScreen", "HideOnlineAccountScreens"):
    set_value(oobe, name, "true")
# This installer is non-interactive. Skip the first-run OOBE flow entirely so
# Windows cannot stop on language/region/keyboard selection.
set_value(oobe, "SkipMachineOOBE", "true")
set_value(oobe, "SkipUserOOBE", "true")

# Keep International-Core before Shell-Setup within the oobeSystem pass.
oobe_system.remove(international)
oobe_system.insert(list(oobe_system).index(shell), international)

for element, name, expected in (
    (setup_ui, "UILanguage", "en-US"),
    (international_winpe, "InputLocale", "0409:00000409"),
    (international_winpe, "SystemLocale", "en-US"),
    (international_winpe, "UILanguage", "en-US"),
    (international_winpe, "UILanguageFallback", "en-US"),
    (international_winpe, "UserLocale", "id-ID"),
    (international, "InputLocale", "0409:00000409"),
    (international, "SystemLocale", "en-US"),
    (international, "UILanguage", "en-US"),
    (international, "UILanguageFallback", "en-US"),
    (international, "UserLocale", "id-ID"),
):
    assert_value(element, name, expected)

ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)
print("DANKA_OOBE_PATCH_OK architecture=%s WinPE=en-US/US/id-ID specialize=en-US/US/id-ID OOBE=skipped" % architecture)
EOF_DANKA_BOOT_OOBE
    unix2dos "$_danka_autounattend" 2>/dev/null || true
'''
data = data.replace(boot_wim_marker, boot_oobe + "\n" + boot_wim_marker, 1)

bats_marker = "    # bat 列表\n    bats="
if bats_marker not in data:
    bats_marker = "    # bat list\n    bats="
if bats_marker not in data:
    raise SystemExit("modify_windows bats marker not found")

bootstrap = r'''
    # Preconfigure OOBE before first Windows boot and skip the interactive first-run flow.
    # install_windows already detected and validated the WIM architecture before calling modify_windows.
    # Reuse that value instead of reading a hard-coded ControlSet001 from the SYSTEM hive.
    _danka_arch=${arch:-}
    if [ -z "$_danka_arch" ]; then
        # Other modify_windows entry points may not have install_windows' WIM arch in scope.
        # Use the upstream detector only as a fallback for those paths.
        _danka_arch=$(get_windows_arch_from_windows_drive "$os_dir" | tr '[:upper:]' '[:lower:]')
    fi
    _danka_arch=$(printf '%s' "$_danka_arch" | tr '[:upper:]' '[:lower:]')
    case "$_danka_arch" in
        amd64|x86_64) _danka_arch=amd64 ;;
        x86|i386) _danka_arch=x86 ;;
        arm64|aarch64) _danka_arch=arm64 ;;
        *) error_and_exit "Danka OOBE patch: cannot determine Windows architecture (arch='$_danka_arch')." ;;
    esac
    # Keep the embedded answer file separate from Panther's cached/annotated unattend.xml.
    _danka_panther=$(get_path_in_correct_case "$os_dir/Windows/Panther")
    mkdir -p "$_danka_panther"
    # Windows Setup consumes Panther\\Unattend.xml. Keep the old nested copy too
    # because some generalized images already reference that location.
    _danka_unattend=$(get_path_in_correct_case "$_danka_panther/Unattend.xml")
    _danka_nested_unattend=$(get_path_in_correct_case "$_danka_panther/Unattend/Unattend.xml")
    if [ -f "$_danka_unattend" ]; then
        cp -p "$_danka_unattend" "$_danka_unattend.danka-backup"
    fi
    if [ -f "$_danka_nested_unattend" ]; then
        cp -p "$_danka_nested_unattend" "$_danka_nested_unattend.danka-backup"
    fi
    # trans.sh runs in a fresh Alpine boot environment; install Python here too.
    apk add python3
    python3 - "$_danka_unattend" "$_danka_arch" <<'EOF_DANKA_UNATTEND'
import os
import sys
import xml.etree.ElementTree as ET

path, architecture = sys.argv[1], sys.argv[2]
namespace = "urn:schemas-microsoft-com:unattend"
ET.register_namespace("", namespace)

def tag(name):
    return "{%s}%s" % (namespace, name)

try:
    root = ET.parse(path).getroot()
    if root.tag != tag("unattend"):
        raise ValueError("unexpected unattend root element")
except (ET.ParseError, OSError, ValueError):
    root = ET.Element(tag("unattend"))

def set_value(parent, name, value):
    for child in list(parent):
        if child.tag == tag(name):
            parent.remove(child)
    ET.SubElement(parent, tag(name)).text = value

specialize = None
for node in root.findall(tag("settings")):
    if node.get("pass") == "specialize":
        specialize = node
        break
if specialize is None:
    specialize = ET.SubElement(root, tag("settings"), {"pass": "specialize"})

def get_specialize_component(name):
    for node in specialize.findall(tag("component")):
        if node.get("name") == name and node.get("processorArchitecture") == architecture:
            return node
    return ET.SubElement(specialize, tag("component"), {
        "name": name,
        "processorArchitecture": architecture,
        "publicKeyToken": "31bf3856ad364e35",
        "language": "neutral",
        "versionScope": "nonSxS",
    })

specialize_international = get_specialize_component("Microsoft-Windows-International-Core")
set_value(specialize_international, "InputLocale", "0409:00000409")
set_value(specialize_international, "SystemLocale", "en-US")
set_value(specialize_international, "UILanguage", "en-US")
set_value(specialize_international, "UILanguageFallback", "en-US")
set_value(specialize_international, "UserLocale", "en-US")

settings = None
for node in root.findall(tag("settings")):
    if node.get("pass") == "oobeSystem":
        settings = node
        break
if settings is None:
    settings = ET.SubElement(root, tag("settings"), {"pass": "oobeSystem"})

def get_component(name):
    for node in settings.findall(tag("component")):
        if node.get("name") == name and node.get("processorArchitecture") == architecture:
            return node
    return ET.SubElement(settings, tag("component"), {
        "name": name,
        "processorArchitecture": architecture,
        "publicKeyToken": "31bf3856ad364e35",
        "language": "neutral",
        "versionScope": "nonSxS",
    })

international = get_component("Microsoft-Windows-International-Core")
set_value(international, "InputLocale", "0409:00000409")
set_value(international, "SystemLocale", "en-US")
set_value(international, "UILanguage", "en-US")
set_value(international, "UILanguageFallback", "en-US")
set_value(international, "UserLocale", "en-US")

shell = get_component("Microsoft-Windows-Shell-Setup")
oobe = shell.find(tag("OOBE"))
if oobe is None:
    oobe = ET.SubElement(shell, tag("OOBE"))
set_value(oobe, "HideEULAPage", "true")
set_value(oobe, "HideLocalAccountScreen", "true")
set_value(oobe, "HideWirelessSetupInOOBE", "true")
set_value(oobe, "HideOEMRegistrationScreen", "true")
set_value(oobe, "HideOnlineAccountScreens", "true")
set_value(oobe, "ProtectYourPC", "3")
set_value(oobe, "SkipMachineOOBE", "true")
set_value(oobe, "SkipUserOOBE", "true")

os.makedirs(os.path.dirname(path), exist_ok=True)
ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)
# Also place the exact same answer file in Panther\\Unattend for generalized images
# that retain the original reinstall directory layout.
nested = os.path.join(os.path.dirname(path), "Unattend", "Unattend.xml")
if os.path.normcase(nested) != os.path.normcase(path):
    os.makedirs(os.path.dirname(nested), exist_ok=True)
    ET.ElementTree(root).write(nested, encoding="utf-8", xml_declaration=True)
print("Danka OOBE answer file configured: UI=en-US, keyboard=US, region=en-US, OOBE=skipped")
EOF_DANKA_UNATTEND
    unix2dos "$_danka_unattend" 2>/dev/null || true

    # VHD images boot directly into the restored Windows installation instead of
    # running the ISO/boot.wim Setup flow. Put a minimal, upstream-compatible
    # answer file in every OOBE/Sysprep location Windows commonly probes.
    _danka_oobe_xml=$os_dir/Windows/Temp/danka-oobe-unattend.xml
    cat > "$_danka_oobe_xml" <<EOF_DANKA_DIRECT_OOBE
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend">
  <settings pass="specialize">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="$_danka_arch" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <InputLocale>0409:00000409</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UILanguageFallback>en-US</UILanguageFallback>
      <UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="$_danka_arch" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <ComputerName>*</ComputerName>
      <TimeZone>UTC</TimeZone>
    </component>
  </settings>
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" processorArchitecture="$_danka_arch" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <InputLocale>0409:00000409</InputLocale>
      <SystemLocale>en-US</SystemLocale>
      <UILanguage>en-US</UILanguage>
      <UILanguageFallback>en-US</UILanguageFallback>
      <UserLocale>en-US</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" processorArchitecture="$_danka_arch" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <ProtectYourPC>3</ProtectYourPC>
        <SkipMachineOOBE>true</SkipMachineOOBE>
        <SkipUserOOBE>true</SkipUserOOBE>
      </OOBE>
      <TimeZone>UTC</TimeZone>
    </component>
  </settings>
</unattend>
EOF_DANKA_DIRECT_OOBE
    unix2dos "$_danka_oobe_xml" 2>/dev/null || true

    _danka_sysprep=$(get_path_in_correct_case "$os_dir/Windows/System32/Sysprep")
    _danka_panther=$(get_path_in_correct_case "$os_dir/Windows/Panther")
    mkdir -p "$_danka_sysprep" "$_danka_sysprep/Panther" "$_danka_panther" "$_danka_panther/Unattend"

    cp -f "$_danka_oobe_xml" "$_danka_sysprep/unattend.xml"
    cp -f "$_danka_oobe_xml" "$_danka_sysprep/Panther/unattend.xml"
    cp -f "$_danka_oobe_xml" "$_danka_panther/Unattend.xml"
    cp -f "$_danka_oobe_xml" "$_danka_panther/Unattend/Unattend.xml"

    rm -f "$_danka_oobe_xml"

    cat << 'EOF_DANKA_PASSWORD_PS1' > "$os_dir/windows-set-admin-password.ps1"
$ErrorActionPreference = 'Stop'
$source = Join-Path $env:SystemRoot 'Temp\danka-admin-password.b64'
if (-not (Test-Path -LiteralPath $source)) { exit 1 }
$passwordBytes = [Convert]::FromBase64String((Get-Content -LiteralPath $source -Raw).Trim())
try {
    $password = [Text.Encoding]::UTF8.GetString($passwordBytes)
    for ($attempt = 1; $attempt -le 10; $attempt++) {
        try {
            $administrator = $null
            if (Get-Command Get-LocalUser -ErrorAction SilentlyContinue) {
                $administrator = $null
            if (Get-Command Get-LocalUser -ErrorAction SilentlyContinue) {
                $administrator = Get-LocalUser | Where-Object { $_.SID.Value -like '*-500' } | Select-Object -First 1
            }
            }
            if (-not $administrator) {
                $administrator = Get-CimInstance Win32_UserAccount -Filter 'LocalAccount=True' | Where-Object { $_.SID -like '*-500' } | Select-Object -First 1
            }
            if (-not $administrator) { throw 'Administrator account not found' }
            if (Get-Command Set-LocalUser -ErrorAction SilentlyContinue) {
                $secure = ConvertTo-SecureString $password -AsPlainText -Force
                Set-LocalUser -Name $administrator.Name -Password $secure -PasswordNeverExpires $true
                Enable-LocalUser -Name $administrator.Name -ErrorAction SilentlyContinue
            } else {
                $account = [ADSI]("WinNT://" + $env:COMPUTERNAME + "/" + $administrator.Name + ",user")
                $account.SetPassword($password)
                $flags = [int]$account.Get('UserFlags')
                $account.Put('UserFlags', (($flags -band (-bnot 2)) -bor 65536))
                $account.SetInfo()
            }
            exit 0
        } catch {
            Start-Sleep -Seconds 2
        }
    }
    exit 1
} finally {
    if ($passwordBytes) { [Array]::Clear($passwordBytes, 0, $passwordBytes.Length) }
    $password = $null
}
EOF_DANKA_PASSWORD_PS1
    cat << 'EOF_DANKA_PASSWORD_BAT' > "$os_dir/windows-set-admin-password.bat"
@echo off
del "%SystemRoot%\danka-password-ready" >nul 2>&1
powershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%SystemDrive%\windows-set-admin-password.ps1" >> "%SystemDrive%\windows-setup.log" 2>&1
if errorlevel 1 exit /b 1
echo ready>"%SystemRoot%\danka-password-ready"
del "%SystemDrive%\windows-set-admin-password.ps1" >nul 2>&1
del "%~f0" >nul 2>&1
exit /b 0
EOF_DANKA_PASSWORD_BAT
    unix2dos "$os_dir/windows-set-admin-password.ps1" 2>/dev/null || true
    unix2dos "$os_dir/windows-set-admin-password.bat" 2>/dev/null || true

    # Keep Danka's UTF-8 bootstrap copy separate from upstream's UTF-16LE
    # unattend value (which includes the upstream AdministratorPassword suffix).
    _danka_bootstrap_password=/configs/danka-password-windows-administrator-utf8-base64
    if [ ! -s "$_danka_bootstrap_password" ]; then
        error_and_exit "Danka UTF-8 Administrator password bootstrap file is missing."
    fi
    _danka_pw=$(get_path_in_correct_case "$os_dir/Windows/Temp/danka-admin-password.b64")
    mkdir -p "$(dirname "$_danka_pw")"
    cp -f "$_danka_bootstrap_password" "$_danka_pw"

    cat << 'EOF_DANKA_RDP_BAT' > "$os_dir/windows-fix-rdp.bat"
@echo off
setlocal EnableExtensions
set "DANKA_LOG=%SystemDrive%\windows-setup.log"
echo [%date% %time%] danka RDP bootstrap start>>"%DANKA_LOG%"

rem RDP compatibility mode for legacy Windows Server 2012 R2 clients.
rem Disable NLA/CredSSP negotiation so current Windows mstsc can connect to this legacy image.
reg add "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\CredSSP\Parameters" /v AllowEncryptionOracle /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server" /v fDenyTSConnections /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp" /v UserAuthentication /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp" /v SecurityLayer /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp" /v MinEncryptionLevel /t REG_DWORD /d 3 /f >nul 2>&1
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v SecurityLayer /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v UserAuthentication /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v MinEncryptionLevel /t REG_DWORD /d 3 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Lsa" /v LmCompatibilityLevel /t REG_DWORD /d 3 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Lsa\MSV1_0" /v RestrictReceivingNTLMTraffic /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Lsa\MSV1_0" /v RestrictSendingNTLMTraffic /t REG_DWORD /d 0 /f >nul 2>&1
echo [%date% %time%] Legacy RDP compatibility configured: NLA=off SecurityLayer=RDP CredSSP=compatibility NTLM=allowed>>"%DANKA_LOG%"
for %%F in ("%SystemDrive%\windows-set-netconf-*.bat") do (
    if exist "%%~fF" call "%%~fF" >>"%DANKA_LOG%" 2>&1
)

if not exist "%SystemRoot%\danka-password-ready" (
    if exist "%SystemDrive%\windows-set-admin-password.bat" call "%SystemDrive%\windows-set-admin-password.bat"
    if not exist "%SystemRoot%\danka-password-ready" (
        echo [%date% %time%] ERROR: Administrator password bootstrap failed>>"%DANKA_LOG%"
        exit /b 1
    )
)

reg add "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System" /v DisableCAD /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v DisableCAD /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server" /v fDenyTSConnections /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp" /v UserAuthentication /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp" /v SecurityLayer /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System\CredSSP\Parameters" /v AllowEncryptionOracle /t REG_DWORD /d 1 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Lsa" /v LmCompatibilityLevel /t REG_DWORD /d 3 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Lsa\MSV1_0" /v RestrictReceivingNTLMTraffic /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SYSTEM\CurrentControlSet\Control\Lsa\MSV1_0" /v RestrictSendingNTLMTraffic /t REG_DWORD /d 0 /f >nul 2>&1
rem Keep the interactive Windows shell explicit for RDP sessions.
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v Shell /t REG_SZ /d explorer.exe /f >nul 2>&1
reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon" /v Userinit /t REG_SZ /d "%SystemRoot%\system32\userinit.exe," /f >nul 2>&1
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v SecurityLayer /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v UserAuthentication /t REG_DWORD /d 0 /f >nul 2>&1
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v MinEncryptionLevel /t REG_DWORD /d 3 /f >nul 2>&1
rem Force legacy XDDM graphics for Windows Server 2012 R2 RDP sessions.
rem This avoids black-screen rendering failures on old virtual display stacks.
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v fEnableWddmDriver /t REG_DWORD /d 0 /f >nul 2>&1
rem Avoid remote/domain user-configuration lookups during local VPS logon.
reg add "HKLM\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services" /v fQueryUserConfigFromLocalMachine /t REG_DWORD /d 1 /f >nul 2>&1

rem Danka safe resource tuning: disable non-essential background services only.
rem Keep TermService, UmRdpService, SessionEnv, RPC, network, firewall, Defender,
rem Windows Update, AudioSrv and Spooler available for RDP and redirected devices.
for %%S in (WSearch SysMain RemoteRegistry Fax bthserv TabletInputService MapsBroker RetailDemo WMPNetworkSvc CscService TrkWks) do (
    sc query "%%S" >nul 2>&1
    if not errorlevel 1 (
        sc stop "%%S" >>"%DANKA_LOG%" 2>&1
        sc config "%%S" start= disabled >>"%DANKA_LOG%" 2>&1
    )
)

rem Avoid hibernation and prefer the High Performance power scheme on a VPS.
powercfg /hibernate off >>"%DANKA_LOG%" 2>&1
powercfg /setactive SCHEME_MIN >>"%DANKA_LOG%" 2>&1
powercfg /change monitor-timeout-ac 0 >>"%DANKA_LOG%" 2>&1
powercfg /change standby-timeout-ac 0 >>"%DANKA_LOG%" 2>&1

rem Do not launch Server Manager automatically at each interactive logon.
reg add "HKLM\SOFTWARE\Microsoft\ServerManager" /v DoNotOpenServerManagerAtLogon /t REG_DWORD /d 1 /f >>"%DANKA_LOG%" 2>&1

netsh advfirewall firewall set rule group="remote desktop" new enable=Yes >nul 2>&1
netsh advfirewall firewall add rule name="Allow-Danka-RDP-TCP" dir=in action=allow protocol=TCP localport=3389 >nul 2>&1
netsh advfirewall firewall add rule name="Allow-Danka-RDP-UDP" dir=in action=allow protocol=UDP localport=3389 >nul 2>&1
sc config TermService start= auto >>"%DANKA_LOG%" 2>&1
sc stop TermService >>"%DANKA_LOG%" 2>&1
sc start TermService >>"%DANKA_LOG%" 2>&1
if errorlevel 1 (
    echo [%date% %time%] ERROR: TermService failed to start.>>"%DANKA_LOG%"
    exit /b 1
)
for /l %%i in (1,1,30) do (
    netstat -ano | findstr /i ":3389" | findstr /i "LISTENING" >nul && goto DANKA_RDP_LISTENING
    timeout /t 1 /nobreak >nul
)
echo [%date% %time%] ERROR: RDP listener did not open on TCP 3389.>>"%DANKA_LOG%"
exit /b 1
:DANKA_RDP_LISTENING
echo ready>"%SystemRoot%\danka-rdp-ready"
echo [%date% %time%] danka RDP bootstrap complete>>"%DANKA_LOG%"
if exist "%SystemDrive%\windows-del-gpo.bat" call "%SystemDrive%\windows-del-gpo.bat" >>"%DANKA_LOG%" 2>&1
schtasks /Delete /TN "DankaRdpBootstrap" /F >nul 2>&1
del "%~f0" >nul 2>&1
exit /b 0
EOF_DANKA_RDP_BAT
    unix2dos "$os_dir/windows-fix-rdp.bat" 2>/dev/null || true

    cat << 'EOF_DANKA_WATCHDOG' > "$os_dir/windows-rdp-watchdog.bat"
@echo off
setlocal EnableExtensions
if exist "%SystemRoot%\danka-rdp-ready" exit /b 0
rem Task Scheduler's default IgnoreNew policy prevents overlapping task instances.
if exist "%SystemDrive%\windows-fix-rdp.bat" call "%SystemDrive%\windows-fix-rdp.bat"
exit /b %ERRORLEVEL%
EOF_DANKA_WATCHDOG
    unix2dos "$os_dir/windows-rdp-watchdog.bat" 2>/dev/null || true
    cat << 'EOF_DANKA_REGISTER_TASK' > "$os_dir/windows-rdp-register-task.bat"
@echo off
set "DANKA_LOG=%SystemDrive%\windows-setup.log"
echo [%date% %time%] Registering SYSTEM RDP bootstrap task.>>"%DANKA_LOG%"
schtasks /Create /TN "DankaRdpBootstrap" /SC MINUTE /MO 2 /RU SYSTEM /RL HIGHEST /TR "cmd.exe /c %SystemDrive%\windows-rdp-watchdog.bat" /F >>"%DANKA_LOG%" 2>&1
if errorlevel 1 (
    echo [%date% %time%] ERROR: Task registration failed; running watchdog directly.>>"%DANKA_LOG%"
    call "%SystemDrive%\windows-rdp-watchdog.bat"
    exit /b %ERRORLEVEL%
)
schtasks /Run /TN "DankaRdpBootstrap" >>"%DANKA_LOG%" 2>&1
if errorlevel 1 (
    echo [%date% %time%] ERROR: Could not start scheduled task; running watchdog directly.>>"%DANKA_LOG%"
    call "%SystemDrive%\windows-rdp-watchdog.bat"
)
exit /b 0
EOF_DANKA_REGISTER_TASK
    unix2dos "$os_dir/windows-rdp-register-task.bat" 2>/dev/null || true
    bats="windows-rdp-register-task.bat $bats"
'''

data = data.replace(bats_marker, bats_marker + "\n" + bootstrap, 1)

gpo_marker = '        download $confhome/windows-del-gpo.bat $os_dir/windows-del-gpo.bat'
if gpo_marker not in data:
    raise SystemExit("windows-del-gpo marker not found")

gpo = r'''        cat << 'EOF_DANKA_GPO_CLEANUP' > "$os_dir/windows-del-gpo.bat"
@echo off
if not exist "%SystemRoot%\danka-rdp-ready" exit /b 0
mode con cp select=437 >nul
setlocal enabledelayedexpansion
set "files[1]=%windir%\System32\GroupPolicy\gpt.ini"
set "files[2]=%windir%\System32\GroupPolicy\Machine\Scripts\scripts.ini"
for %%i in (1 2) do (
    set "ini=!files[%%i]!"
    if exist "!ini!.orig" (
        move /y "!ini!.orig" "!ini!"
    ) else (
        del "!ini!"
    )
)
del "%~f0"
EOF_DANKA_GPO_CLEANUP
        unix2dos "$os_dir/windows-del-gpo.bat" 2>/dev/null || true

        _danka_software_hive=$(get_path_in_correct_case "$os_dir/Windows/System32/config/SOFTWARE")
        if [ -f "$_danka_software_hive" ]; then
            _danka_gpo_reg=/tmp/danka-gpo-rdp.reg
            cat >"$_danka_gpo_reg" <<'EOF_DANKA_GPO_REG'
[\Microsoft]

[\Microsoft\Windows]

[\Microsoft\Windows\CurrentVersion]

[\Microsoft\Windows\CurrentVersion\Group Policy]

[\Microsoft\Windows\CurrentVersion\Group Policy\Scripts]

[\Microsoft\Windows\CurrentVersion\Group Policy\Scripts\Startup]

[\Microsoft\Windows\CurrentVersion\Group Policy\Scripts\Startup\0]
"GPO-ID"="LocalGPO"
"SOM-ID"="Local"
"FileSysPath"="C:\\Windows\\System32\\GroupPolicy\\Machine"
"DisplayName"="Local Group Policy"
"GPOName"="Local Group Policy"
"PSScriptOrder"=dword:00000001

[\Microsoft\Windows\CurrentVersion\Group Policy\Scripts\Startup\0\0]
"Script"="C:\\windows-fix-rdp.bat"
"Parameters"=""
"IsPowershell"=dword:00000000
"ExecTime"=hex(b):00,00,00,00,00,00,00,00

[\Microsoft\Windows\CurrentVersion\Policies\System]
"RunStartupScriptSync"=dword:00000001

[\Policies]

[\Policies\Microsoft]

[\Policies\Microsoft\Windows]

[\Policies\Microsoft\Windows\System]
"GpNetworkStartTimeoutPolicyValue"=dword:0000003c

[\Policies\Microsoft\Windows NT]

[\Policies\Microsoft\Windows NT\CurrentVersion]

[\Policies\Microsoft\Windows NT\CurrentVersion\Winlogon]
"SyncForegroundPolicy"=dword:00000001
EOF_DANKA_GPO_REG
            apk add hivex-perl >/dev/null
            if ! timeout 60s hivexregedit --merge "$_danka_software_hive" "$_danka_gpo_reg"; then
                echo "WARNING: Could not register Danka RDP startup policy in SOFTWARE hive; SetupComplete fallback remains enabled." >&2
            fi
            apk del hivex-perl >/dev/null 2>&1 || true
        fi
'''
data = data.replace(gpo_marker, gpo_marker + "\n" + gpo, 1)


end_marker = "\n}\n\nget_axx64()"
if end_marker not in data:
    raise SystemExit("modify_windows end marker not found")

system_gate = r'''    # Keep RDP available from the first Windows boot.
    # The upstream Windows unattend already enables RDP and sets the Administrator
    # password from reinstall.sh, so startup scripts must not be a prerequisite
    # for exposing TCP 3389.
    _danka_system_hive=$(get_path_in_correct_case "$os_dir/Windows/System32/config/SYSTEM")
    if ! [ -f "$_danka_system_hive" ]; then
        error_and_exit "Cannot locate Windows SYSTEM hive to configure RDP baseline."
    fi
    _danka_select_export=$(timeout 15s hivexregedit --export "$_danka_system_hive" '\Select' 2>/dev/null || true)
    _danka_current_hex=$(printf '%s\n' "$_danka_select_export" | grep -i '"Current"=dword:' | head -n 1 | sed 's/.*dword://')
    if [ -z "$_danka_current_hex" ]; then
        _danka_current_hex=$(printf '%s\n' "$_danka_select_export" | grep -i '"Default"=dword:' | head -n 1 | sed 's/.*dword://')
    fi

    # Enumerate actual top-level ControlSet keys. Do not assume ControlSet001:
    # some Windows images use a different active set or only contain another set.
    # hivexsh ls lists immediate hive subkeys without exporting the full SYSTEM hive.
    _danka_system_root_listing=$(printf 'ls\nquit\n' | timeout 15s hivexsh "$_danka_system_hive" 2>/dev/null || true)
    _danka_controlset_list=$(printf '%s\n' "$_danka_system_root_listing" | grep -oE 'ControlSet[0-9]{3}' | sort -u || true)
    _danka_controlset=

    case "$_danka_current_hex" in
        ""|*[!0-9a-fA-F]*)
            echo "[PATCH] WARNING: SYSTEM\\Select Current/Default unavailable; selecting an existing control set."
            ;;
        *)
            _danka_current_number=$((0x$_danka_current_hex))
            if [ "$_danka_current_number" -ge 1 ] && [ "$_danka_current_number" -le 999 ]; then
                _danka_candidate=$(printf 'ControlSet%03d' "$_danka_current_number")
                if printf '%s\n' "$_danka_controlset_list" | grep -Fxq "$_danka_candidate"; then
                    _danka_controlset=$_danka_candidate
                fi
            fi
            ;;
    esac

    if [ -z "$_danka_controlset" ] && [ -n "$_danka_controlset_list" ]; then
        _danka_controlset=$(printf '%s\n' "$_danka_controlset_list" | head -n 1)
        echo "[PATCH] WARNING: Active set could not be resolved; using existing $_danka_controlset."
    fi

    if [ -n "$_danka_controlset" ]; then
        echo "[PATCH] Windows SYSTEM control set: $_danka_controlset"
        _danka_system_reg=/tmp/danka-rdp-baseline.reg
        {
            printf '[\\Setup]\n'
            printf '"UnattendFile"="C:\\\\Windows\\\\Panther\\\\Unattend.xml"\n\n'
            printf '[\\%s\\Services\\TermService]\n' "$_danka_controlset"
            printf '"Start"=dword:00000002\n\n'
            printf '[\\%s\\Control\\Terminal Server]\n' "$_danka_controlset"
            printf '"fDenyTSConnections"=dword:00000000\n\n'
            printf '[\\%s\\Control\\Terminal Server\\WinStations\\RDP-Tcp]\n' "$_danka_controlset"
            printf '"UserAuthentication"=dword:00000000\n'
            printf '"SecurityLayer"=dword:00000000\n'
            printf '"MinEncryptionLevel"=dword:00000003\n'
        } >"$_danka_system_reg"
    else
        echo "[PATCH] WARNING: No ControlSetNNN keys found in SYSTEM hive; keeping mandatory offline UnattendFile pointer."
        _danka_system_reg=/tmp/danka-rdp-baseline.reg
        {
            printf '[\\Setup]\n'
            printf '"UnattendFile"="C:\\\\Windows\\\\Panther\\\\Unattend.xml"\n'
        } >"$_danka_system_reg"
    fi
    _danka_software_hive=$(get_path_in_correct_case "$os_dir/Windows/System32/config/SOFTWARE")
    _danka_software_reg=/tmp/danka-rdp-software-baseline.reg
    cat >"$_danka_software_reg" <<'EOF_DANKA_RDP_SOFTWARE'
[\Microsoft]

[\Microsoft\Windows]

[\Microsoft\Windows\CurrentVersion]

[\Microsoft\Windows\CurrentVersion\Policies]

[\Microsoft\Windows\CurrentVersion\Policies\System]

[\Microsoft\Windows\CurrentVersion\Policies\System\CredSSP]

[\Microsoft\Windows\CurrentVersion\Policies\System\CredSSP\Parameters]
"AllowEncryptionOracle"=dword:00000001

[\Microsoft\Windows NT]

[\Microsoft\Windows NT\CurrentVersion]

[\Microsoft\Windows NT\CurrentVersion\Winlogon]
"Shell"="explorer.exe"
"Userinit"="C:\\Windows\\system32\\userinit.exe,"

[\Policies]

[\Policies\Microsoft]

[\Policies\Microsoft\Windows NT]

[\Policies\Microsoft\Windows NT\Terminal Services]
"SecurityLayer"=dword:00000000
"UserAuthentication"=dword:00000000
"MinEncryptionLevel"=dword:00000003
"fEnableWddmDriver"=dword:00000000
"fQueryUserConfigFromLocalMachine"=dword:00000001

[\Microsoft\Windows\CurrentVersion\OOBE]
"BypassNRO"=dword:00000001

[\Microsoft\Windows\CurrentVersion\Setup]

[\Microsoft\Windows\CurrentVersion\Setup\OOBE]
"SkipMachineOOBE"=dword:00000001
"SkipUserOOBE"=dword:00000001
"HideEULAPage"=dword:00000001
"HideOEMRegistrationScreen"=dword:00000001
"HideOnlineAccountScreens"=dword:00000001
"HideWirelessSetupInOOBE"=dword:00000001
"ProtectYourPC"=dword:00000003

[\Policies\Microsoft\Windows]

[\Policies\Microsoft\Windows\OOBE]
"HideEULAPage"=dword:00000001
"HideOEMRegistrationScreen"=dword:00000001
"HideOnlineAccountScreens"=dword:00000001
"HideWirelessSetupInOOBE"=dword:00000001
EOF_DANKA_RDP_SOFTWARE
    apk add hivex-perl >/dev/null
    if [ -n "$_danka_system_reg" ]; then
        if ! timeout 60s hivexregedit --merge "$_danka_system_hive" "$_danka_system_reg"; then
            apk del hivex-perl >/dev/null 2>&1 || true
            error_and_exit "Cannot configure Windows SYSTEM hive for RDP baseline."
        fi
    fi
    if ! timeout 60s hivexregedit --merge "$_danka_software_hive" "$_danka_software_reg"; then
        apk del hivex-perl >/dev/null 2>&1 || true
        error_and_exit "Cannot configure Windows SOFTWARE hive for RDP baseline."
    fi
    apk del hivex-perl >/dev/null 2>&1 || true
'''
data = data.replace(end_marker, "\n" + system_gate + end_marker, 1)

if end_marker not in data:
    raise SystemExit("modify_windows end marker not found")
fallback = r'''    # SetupComplete creates and starts a recurring SYSTEM task. The task retries
    # the bootstrap every two minutes until RDP is fully configured, even across
    # reboots and without an interactive logon.
    _danka_setup_complete=$(get_path_in_correct_case "$os_dir/Windows/Setup/Scripts/SetupComplete.cmd")
    mkdir -p "$(dirname "$_danka_setup_complete")"
    _danka_setup_original=$(mktemp)
    if [ -f "$_danka_setup_complete" ]; then
        grep -Fiv 'windows-fix-rdp.bat' "$_danka_setup_complete" >"$_danka_setup_original" || true
    fi
    _danka_setup_mod=$(mktemp)
    cat >"$_danka_setup_mod" <<'EOF_DANKA_SETUP_TASK'
@echo off
set "DANKA_LOG=%SystemDrive%\windows-setup.log"
schtasks /Create /TN "DankaRdpBootstrap" /SC MINUTE /MO 2 /RU SYSTEM /RL HIGHEST /TR "cmd.exe /c %SystemDrive%\windows-rdp-watchdog.bat" /F >>"%DANKA_LOG%" 2>&1
if errorlevel 1 (
  echo [%date% %time%] ERROR: Could not register DankaRdpBootstrap scheduled task; running bootstrap directly.>>"%DANKA_LOG%"
  call "%SystemDrive%\windows-rdp-watchdog.bat"
) else (
  schtasks /Run /TN "DankaRdpBootstrap" >>"%DANKA_LOG%" 2>&1
  if errorlevel 1 call "%SystemDrive%\windows-rdp-watchdog.bat"
)
EOF_DANKA_SETUP_TASK
    cat "$_danka_setup_original" >>"$_danka_setup_mod"
    unix2dos "$_danka_setup_mod" 2>/dev/null || true
    cat "$_danka_setup_mod" >"$_danka_setup_complete"
    rm -f "$_danka_setup_mod" "$_danka_setup_original"
'''
data = data.replace(end_marker, "\n" + fallback + end_marker, 1)


# Danka VHD/VHDX installer patch: patch the extracted trans.sh in-place.
# Use anchors that exist exactly once in the upstream trans.sh. Do not use a
# function header that the injected helper will itself contain.
zstd_helper = r'''get_zstd_frame_content_size() {
    apk add curl python3 >/dev/null
    local header=/tmp/danka-zstd-frame-header
    curl -fsSL --range 0-17 --max-time 20 "$img" 2>/dev/null | head -c 18 >"$header"
    python3 - "$header" <<'PY_DANKA_ZSTD_SIZE'
import sys

data = open(sys.argv[1], "rb").read()
if len(data) < 5 or data[:4] != bytes((0x28, 0xB5, 0x2F, 0xFD)):
    raise SystemExit("Zstandard frame header is missing or unsupported")

descriptor = data[4]
content_size_flag = descriptor >> 6
single_segment = (descriptor >> 5) & 1
dictionary_flag = descriptor & 0x03
position = 5 + (0 if single_segment else 1) + (0, 1, 2, 4)[dictionary_flag]
content_size_length = {
    0: 1 if single_segment else 0,
    1: 2,
    2: 4,
    3: 8,
}[content_size_flag]
if content_size_length == 0 or len(data) < position + content_size_length:
    raise SystemExit("Zstandard frame does not declare its decompressed size")
size = int.from_bytes(data[position:position + content_size_length], "little")
if content_size_length == 2:
    size += 256
if size <= 0:
    raise SystemExit("Zstandard frame declares an invalid decompressed size")
print(size)
PY_DANKA_ZSTD_SIZE
}
'''

cloud_size_original_anchor = '''get_cloud_image_part_size() {
    # 7
'''
if data.count(cloud_size_original_anchor) != 1:
    raise SystemExit("Unable to locate the unique cloud-image staging-size function")
data = data.replace(
    cloud_size_original_anchor,
    zstd_helper + "\n" + cloud_size_original_anchor,
    1,
)

cloud_size_condition = r'''get_cloud_image_part_size() {
    if [ "$distro" = "dd" ] && { [ "$img_type" = "vhd" ] || [ "$img_type" = "vhdx" ]; }; then
        case "$img_type_warp" in
            *zstd)
                size_bytes=$(get_zstd_frame_content_size) || error_and_exit "Cannot determine decompressed VHD/VHDX size from the Zstandard header; refusing to repartition the disk."
                echo "$(get_part_size_mb_for_file_size_b "$size_bytes")MiB"
                return
                ;;
            "")
                size_bytes=$(get_http_file_size "$img") || error_and_exit "Cannot determine VHD/VHDX file size; refusing to repartition the disk."
                echo "$(get_part_size_mb_for_file_size_b "$size_bytes")MiB"
                return
                ;;
            *)
                error_and_exit "VHD/VHDX containers require a Zstandard or uncompressed image so staging size can be calculated safely."
                ;;
        esac
    fi
    # 7
'''
if data.count(cloud_size_original_anchor) != 1:
    raise SystemExit("Cloud-image staging-size anchor changed unexpectedly after helper injection")
data = data.replace(cloud_size_original_anchor, cloud_size_condition, 1)

late_size_anchor = '''    elif is_use_cloud_image; then
        installer_part_size="$(get_cloud_image_part_size)"
'''
if data.count(late_size_anchor) != 1:
    raise SystemExit("Unable to locate the unique cloud-image staging-size call")
data = data.replace(
    late_size_anchor,
    '    elif is_use_cloud_image; then\n        [ -n "$installer_part_size" ] || installer_part_size="$(get_cloud_image_part_size)"\n',
    1,
)

create_part_anchor = '''create_part() {
    # 除了 dd 都会用到
    info "Create Part"
'''
create_part_prefix = '''create_part() {
    # 除了 dd 都会用到
    info "Create Part"

    # Calculate container staging requirements before the first destructive disk operation.
    if [ "$distro" = "dd" ] && { [ "$img_type" = "vhd" ] || [ "$img_type" = "vhdx" ]; }; then
        installer_part_size="$(get_cloud_image_part_size)"
    fi
'''
if data.count(create_part_anchor) != 1:
    raise SystemExit("Unable to locate create_part pre-wipe section")
data = data.replace(create_part_anchor, create_part_prefix, 1)

mode_anchor = '''    if [ "$distro" = "dd" ] && [ "$img_type" = "qemu" ]; then
'''
if data.count(mode_anchor) != 1:
    raise SystemExit("Unable to locate DD QEMU mode selection")
vhd_mode = '''    if [ "$distro" = "dd" ] && { [ "$img_type" = "vhd" ] || [ "$img_type" = "vhdx" ]; }; then
        cloud_image=1
    fi

'''
data = data.replace(mode_anchor, vhd_mode + mode_anchor, 1)

raw_case_anchor = (
    "        raw)\n"
    "            # 暂时没用到 raw 格式的云镜像\n"
)
if data.count(raw_case_anchor) != 1:
    raise SystemExit("Unable to locate cloud-image DD dispatch")
container_case = r'''        vhd|vhdx)
            create_part
            download_qcow

            image_info=$(qemu-img info --output=json "$qcow_file") || error_and_exit "QEMU cannot read the downloaded Windows virtual disk."
            backing_file=$(printf '%s\n' "$image_info" | sed -n 's/^[[:space:]]*"backing-filename":[[:space:]]*"\(.*\)".*/\1/p' | head -n 1)
            [ -z "$backing_file" ] || error_and_exit "Windows image is a differencing disk and requires an unavailable parent image."
            image_format=$(printf '%s\n' "$image_info" | sed -n 's/^[[:space:]]*"format":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
            case "$img_type:$image_format" in
                vhd:vpc|vhdx:vhdx) ;;
                *) error_and_exit "Downloaded container format mismatch: expected $img_type, QEMU detected $image_format." ;;
            esac

            virtual_bytes=$(printf '%s\n' "$image_info" | sed -n 's/^[[:space:]]*"virtual-size":[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1)
            stage_file_bytes=$(stat -c %s "$qcow_file")
            stage_dev=$(findmnt -n -o SOURCE /installer)
            stage_dev=$(readlink -f "$stage_dev")
            stage_partition_bytes=$(blockdev --getsize64 "$stage_dev")
            stage_partno=$(lsblk -nro PARTN "$stage_dev" | head -n 1)
            stage_start_bytes=$(parted -m -s "/dev/$xda" unit B print | awk -F: -v n="$stage_partno" '$1 == n { gsub(/B/, "", $2); print $2; exit }')

            case "$virtual_bytes:$stage_file_bytes:$stage_partition_bytes:$stage_partno:$stage_start_bytes" in
                *[!0-9:]*|:*|*::*) error_and_exit "Could not safely determine Windows image/staging disk geometry." ;;
            esac
            if [ "$stage_file_bytes" -gt "$stage_partition_bytes" ]; then
                error_and_exit "Decompressed Windows image is larger than the installer staging partition."
            fi
            if [ "$virtual_bytes" -gt "$stage_start_bytes" ]; then
                error_and_exit "Windows virtual disk would overwrite its own staged source image; use a larger VPS disk."
            fi

            connect_qcow
            if ! partx -s /dev/nbd0 >/tmp/danka-windows-image-partitions 2>/dev/null; then
                disconnect_qcow
                error_and_exit "QEMU opened the Windows image, but its virtual disk has no readable partition table."
            fi
            partition_count=$(awk 'NR > 1 && $1 ~ /^[0-9]+$/ { n++ } END { print n + 0 }' /tmp/danka-windows-image-partitions)
            if [ "$partition_count" -lt 1 ]; then
                disconnect_qcow
                error_and_exit "Windows image contains no disk partitions."
            fi
            if is_efi; then
                partition_table_format=$(get_partition_table_format /dev/nbd0)
                if [ "$partition_table_format" != "gpt" ] || ! parted -s /dev/nbd0 print | grep -Eiq '(^|[[:space:],])esp([[:space:],]|$)'; then
                    disconnect_qcow
                    error_and_exit "VPS boots in UEFI mode, but this Windows image does not contain a GPT EFI System Partition."
                fi
            fi
            disconnect_qcow

            dd_qcow
            modify_os_on_disk windows
            ;;
'''
data = data.replace(raw_case_anchor, container_case + raw_case_anchor, 1)

with open(trans_path, "w", encoding="utf-8") as f:
    f.write(data)
