"""Preserve Mac symlinks and executable modes while assembling ZIPs on Windows."""
import hashlib
import json
import plistlib
import posixpath
import stat
import struct
import sys
import zipfile
from pathlib import Path

runtime, asar, output, version, arch, icon = sys.argv[1:]
dest = Path(output) / f'CueTwin-{version}-mac-{arch}-preview.zip'
app = 'CueTwin.app/'

def add(z, name, data, mode=0o644):
    info = zipfile.ZipInfo(name)
    info.create_system = 3
    info.external_attr = (stat.S_IFREG | mode) << 16
    info.compress_type = zipfile.ZIP_DEFLATED
    z.writestr(info, data)

installer = '''#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
SOURCE="$PWD/CueTwin.app"
DEST="$HOME/Applications/CueTwin.app"
if [[ "$(uname -s)" != Darwin ]]; then echo "This installer requires macOS."; exit 1; fi
if [[ -e "$DEST" ]]; then
  echo "CueTwin already exists at $DEST. Move it aside before installing this preview."
  read -r -p "Press Return to close. "
  exit 1
fi
mkdir -p "$HOME/Applications"
/usr/bin/ditto "$SOURCE" "$DEST"
# Ad-hoc sign this local preview. This is not an Apple Developer ID signature.
/usr/bin/xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
ENTITLEMENTS="$(mktemp -t cuetwin-entitlements)"
trap 'rm -f "$ENTITLEMENTS"' EXIT
cat > "$ENTITLEMENTS" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.cs.allow-jit</key><true/>
<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
<key>com.apple.security.cs.disable-library-validation</key><true/>
</dict></plist>
PLIST
/usr/bin/codesign --force --deep --sign - --entitlements "$ENTITLEMENTS" "$DEST"
/usr/bin/codesign --verify --deep --strict "$DEST"
echo "Installed to $DEST"
/usr/bin/open "$DEST"
'''
readme = f'''CueTwin {version} — macOS {arch} internal preview

INSTALL
1. Extract this ZIP on a Mac (macOS 11 or newer).
2. Open Install CueTwin.command. It copies CueTwin to ~/Applications,
   applies a local ad-hoc signature, verifies it, and launches the app.
   If macOS blocks the script, open Terminal, type bash followed by a space,
   drag Install CueTwin.command into Terminal, and press Return.
3. Later, open CueTwin from your home Applications folder.

This is an unsigned, unnotarized preview assembled on Windows. No Mac launch
or installation test has been performed. The installer removes quarantine
only from the copied CueTwin app; it does not change system security settings.
Use arm64 for Apple Silicon and x64 for Intel.

MEDIA / AI REQUIREMENTS
FFmpeg and FFprobe must be installed separately for media analysis and export.
If you already use Homebrew, run: brew install ffmpeg
The packaged launcher searches both standard Homebrew binary locations.
Configure your AI provider in Settings; no credentials are included.
Local voice cloning requires a separate runtime. The current bundled app's
voice setup expects Windows Python environments and is unavailable on this Mac
preview. Voice models, saved voices and personal projects are not included.
Screen/audio capture permissions and behavior have not been tested on Mac.
This preview preserves the existing commercial preview mode.
'''

with zipfile.ZipFile(runtime) as source, zipfile.ZipFile(dest, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as target:
    for entry in source.infolist():
        name = entry.filename
        if not name.startswith('Electron.app/'):
            if name in ('LICENSE', 'LICENSES.chromium.html', 'version'):
                add(target, 'Licenses/' + name, source.read(entry))
            continue
        if '/_CodeSignature/' in name or name.endswith('/Resources/default_app.asar'):
            continue
        data = source.read(entry)
        entry.filename = app + name[len('Electron.app/'):]
        if name == 'Electron.app/Contents/Info.plist':
            info = plistlib.loads(data)
            info.update(CFBundleName='CueTwin', CFBundleDisplayName='CueTwin',
                        CFBundleIdentifier='com.cuetwin.app', CFBundleShortVersionString=version,
                        CFBundleVersion=version, CFBundleIconFile='cuetwin.icns',
                        NSMicrophoneUsageDescription='CueTwin records narration for your video projects.',
                        NSCameraUsageDescription='CueTwin uses your camera when you choose to record video.',
                        LSApplicationCategoryType='public.app-category.video')
            data = plistlib.dumps(info)
        target.writestr(entry, data)
    add(target, app + 'Contents/Resources/app.asar', Path(asar).read_bytes())
    png = Path(icon).read_bytes()
    width, height = struct.unpack('>II', png[16:24])
    types = {256: b'ic08', 512: b'ic09', 1024: b'ic10'}
    if width != height or width not in types:
        raise ValueError(f'Unsupported icon dimensions: {width}x{height}')
    chunk = types[width] + struct.pack('>I', len(png) + 8) + png
    add(target, app + 'Contents/Resources/cuetwin.icns', b'icns' + struct.pack('>I', len(chunk) + 8) + chunk)
    add(target, 'Install CueTwin.command', installer.encode(), 0o755)
    add(target, 'README.txt', readme.encode())

with zipfile.ZipFile(dest) as result:
    assert result.testzip() is None, 'ZIP CRC validation failed'
    executable = result.getinfo(app + 'Contents/MacOS/Electron')
    assert executable.external_attr >> 16 & 0o111, 'Executable mode lost'
    binary = result.read(executable)
    assert struct.unpack('<I', binary[4:8])[0] == {'arm64': 0x100000c, 'x64': 0x1000007}[arch]
    symlinks = [e for e in result.infolist() if stat.S_ISLNK(e.external_attr >> 16)]
    assert symlinks, 'Framework symlinks lost'
    links = {e.filename: result.read(e).decode() for e in symlinks}
    def resolve_links(name):
        for _ in range(20):
            parts = name.split('/')
            for count in range(1, len(parts) + 1):
                prefix = '/'.join(parts[:count])
                if prefix in links:
                    name = posixpath.normpath(posixpath.join(posixpath.dirname(prefix), links[prefix], *parts[count:]))
                    break
            else:
                return name
        raise ValueError('Cyclic framework symlink')
    for link in symlinks:
        linked = resolve_links(link.filename)
        assert any(e.filename.rstrip('/') == linked or e.filename.startswith(linked + '/') for e in result.infolist()), linked
    assert hashlib.sha256(result.read(app + 'Contents/Resources/app.asar')).digest() == hashlib.sha256(Path(asar).read_bytes()).digest()
sha = hashlib.sha256(dest.read_bytes()).hexdigest()
dest.with_suffix('.zip.sha256').write_text(f'{sha}  {dest.name}\n')
print(json.dumps({'file': str(dest), 'bytes': dest.stat().st_size, 'sha256': sha,
                  'architecture': arch, 'symlinks': len(symlinks), 'archiveVerified': True,
                  'macLaunchTested': False}))
