"""Build standard macOS Installer PKGs from the verified Mac preview bundles.

Run under Linux/WSL with the standalone macospkg build tool as the first argument.
The tool is build-only; it is not added to CueTwin's dependencies or payload.
"""
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import stat
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile

tool = str(Path(sys.argv[1]).resolve())
root = Path(__file__).resolve().parent.parent
version = json.loads((root / 'package.json').read_text())['version']
output = root / 'release' / 'mac-installer'
output.mkdir(parents=True, exist_ok=True)
work = Path(tempfile.mkdtemp(prefix='cuetwin-installer-'))

def run(*args):
    subprocess.run([tool, *map(str, args)], check=True)

def extract_bundle(archive, payload):
    with zipfile.ZipFile(archive) as source:
        for entry in source.infolist():
            if not entry.filename.startswith(('CueTwin.app/', 'Licenses/')):
                continue
            name = entry.filename.replace('Licenses/', 'CueTwin.app/Contents/Resources/ThirdPartyLicenses/', 1)
            assert not PurePosixPath(name).is_absolute() and '..' not in PurePosixPath(name).parts
            dest = payload / name
            mode = entry.external_attr >> 16
            if entry.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
                dest.chmod(stat.S_IMODE(mode) or 0o755)
            elif stat.S_ISLNK(mode):
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.symlink_to(source.read(entry).decode())
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(source.read(entry))
                dest.chmod(stat.S_IMODE(mode) or 0o644)

entitlements = plistlib.dumps({
    'com.apple.security.cs.allow-jit': True,
    'com.apple.security.cs.allow-unsigned-executable-memory': True,
    'com.apple.security.cs.disable-library-validation': True,
})
for arch, host_arch, label in [('arm64', 'arm64', 'Apple Silicon'), ('x64', 'x86_64', 'Intel')]:
    current = work / arch
    payload, scripts, resources = [current / name for name in ('payload', 'scripts', 'resources')]
    for folder in (payload, scripts, resources):
        folder.mkdir(parents=True)
    archive = root / 'release' / 'mac-preview' / f'CueTwin-{version}-mac-{arch}-preview.zip'
    extract_bundle(archive, payload)
    scripts.joinpath('entitlements.plist').write_bytes(entitlements)
    scripts.joinpath('preinstall').write_text(f'''#!/bin/bash
set -euo pipefail
if [[ "${{3:-/}}" != / ]]; then
  echo "Install CueTwin on the current startup disk." >&2; exit 1
fi
if [[ -L /Applications/CueTwin.app ]]; then
  echo "Move the existing CueTwin application link aside before installing." >&2; exit 1
fi
if [[ "$(/usr/bin/uname -m)" != {host_arch} ]]; then
  echo "This installer is for {label} Macs. Use the matching CueTwin installer." >&2; exit 1
fi
if /usr/bin/pgrep -f '/Applications/CueTwin.app/Contents/MacOS/' >/dev/null; then
  echo "Quit CueTwin, then run this installer again." >&2; exit 1
fi
exit 0
''')
    scripts.joinpath('postinstall').write_text('''#!/bin/bash
set -euo pipefail
if [[ "${3:-/}" != / ]]; then exit 1; fi
APP="/Applications/CueTwin.app"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ ! -d "$APP" || -L "$APP" ]]; then exit 1; fi
# Apply a local ad-hoc signature for this preview, including its Electron helpers.
# This does not grant Developer ID trust or alter Gatekeeper settings.
/usr/bin/codesign --force --deep --sign - --entitlements "$SCRIPT_DIR/entitlements.plist" "$APP"
/usr/bin/codesign --verify --deep --strict "$APP"
exit 0
''')
    for name in ('preinstall', 'postinstall'):
        scripts.joinpath(name).chmod(0o755)
        subprocess.run(['bash', '-n', scripts / name], check=True)
    resources.joinpath('welcome.html').write_text(f'''<!doctype html><html><body style="font-family: -apple-system, Helvetica, sans-serif; padding: 12px">
<h1>Install CueTwin</h1><p>Version {version} for {label} Macs</p>
<p>This installer places CueTwin in Applications. Click Continue, then Install.</p>
<p>Quit CueTwin before installing an update. Your projects and settings are retained.</p>
</body></html>''')
    resources.joinpath('readme.html').write_text('''<!doctype html><html><body style="font-family: -apple-system, Helvetica, sans-serif; padding: 12px">
<h2>Preview requirements</h2><p>macOS 11 or newer.</p>
<p>Media analysis and export require FFmpeg and FFprobe installed separately.
If you use Homebrew, its ffmpeg package provides both.</p>
<p>Configure your AI provider in CueTwin Settings. Local voice cloning currently
requires Windows Python environments and is unavailable in this Mac preview.</p>
<p>This installer and app are not Developer ID signed or notarized. Installation
applies a local ad-hoc app signature. Mac installation and launch have not yet been tested.</p>
</body></html>''')
    resources.joinpath('conclusion.html').write_text('''<!doctype html><html><body style="font-family: -apple-system, Helvetica, sans-serif; padding: 12px">
<h1>CueTwin is installed</h1><p>Open Finder, choose Applications, then open CueTwin.</p>
</body></html>''')
    component = current / 'CueTwin.pkg'
    run('build', payload, component, '--identifier', 'com.cuetwin.app.pkg', '--version', version,
        '--install-location', '/Applications', '--scripts', scripts, '--no-bundle-relocation',
        '--ownership', 'recommended', '--min-os-version', '11.0', '--xattrs', 'none')
    distribution = current / 'Distribution.xml'
    run('product', distribution, '--synthesize', '--package', component, '--title', 'CueTwin',
        '--identifier', 'com.cuetwin.installer', '--version', version,
        '--min-os-version', '11.0', '--host-architectures', host_arch)
    document = ET.parse(distribution)
    tree = document.getroot()
    tree.find('options').set('hostArchitectures', host_arch)
    for tag in ('welcome', 'readme', 'conclusion'):
        ET.SubElement(tree, tag, {'file': f'{tag}.html', 'mime-type': 'text/html'})
    ET.SubElement(tree, 'domains', {'enable_anywhere': 'false', 'enable_currentUserHome': 'false', 'enable_localSystem': 'true'})
    document.write(distribution, encoding='utf-8', xml_declaration=True)
    final = output / f'CueTwin-{version}-{label.replace(" ", "-")}-Installer.pkg'
    run('product', final, '--distribution', distribution, '--package-path', current, '--resources', resources,
        '--host-architectures', host_arch)
    # macospkg 0.5.0 can restore its default architectures while serializing a product.
    # Flatten preserves the corrected Distribution without regenerating its options.
    metadata = json.loads(subprocess.check_output([tool, 'info', str(final), '-o', 'json'], text=True))
    if metadata['distribution']['hostArchitectures'] != [host_arch]:
        normalized = current / 'normalized'
        run('expand', final, normalized, '--verify')
        normalized_distribution = normalized / 'Distribution'
        normalized_tree = ET.parse(normalized_distribution)
        normalized_tree.getroot().find('options').set('hostArchitectures', host_arch)
        normalized_tree.write(normalized_distribution, encoding='utf-8', xml_declaration=True)
        run('flatten', normalized, final)
    # Read the delivered container back and verify its actual extracted payload.
    expanded = current / 'expanded'
    run('expand', final, expanded, '--full', '--verify', '--symlinks', 'real')
    installed = next(expanded.rglob('Payload')) / 'CueTwin.app'
    originals = [file for file in (payload / 'CueTwin.app').rglob('*') if not file.is_dir() or file.is_symlink()]
    for file in originals:
        actual = installed / file.relative_to(payload / 'CueTwin.app')
        if file.is_symlink():
            assert actual.is_symlink() and os.readlink(actual) == os.readlink(file), str(actual)
        else:
            assert actual.read_bytes() == file.read_bytes(), str(actual)
            assert stat.S_IMODE(actual.stat().st_mode) == stat.S_IMODE(file.stat().st_mode), str(actual)
    for name in ('preinstall', 'postinstall', 'entitlements.plist'):
        actual = next(expanded.rglob('Scripts')) / name
        assert actual.read_bytes() == scripts.joinpath(name).read_bytes()
    info = subprocess.check_output([tool, 'info', str(final), '-o', 'json'], text=True)
    assert json.loads(info)['distribution']['hostArchitectures'] == [host_arch]
    final.with_suffix('.inspection.json').write_text(info)
    sha = hashlib.sha256(final.read_bytes()).hexdigest()
    final.with_suffix('.pkg.sha256').write_text(f'{sha}  {final.name}\n')
    print(json.dumps({'file': str(final), 'bytes': final.stat().st_size, 'sha256': sha,
                      'payloadFilesVerified': len(originals), 'macInstallTested': False}), flush=True)
print(f'Build staging: {work}', flush=True)
