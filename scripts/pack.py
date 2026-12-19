#!/usr/bin/env python3
"""Build an offline, deterministic DSPark VSIX from a positive list of runtime files."""
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
from xml.etree import ElementTree as ET
from zipfile import ZIP_STORED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]
MODULES = (
    'extension', 'config', 'session', 'api/client', 'api/history', 'api/models',
    'inline/candidate', 'inline/context', 'inline/policy', 'inline/prompt', 'inline/provider',
    'edits/preview', 'edits/protocol', 'ui/modelPicker',
)
LIBRARY = ('node_modules/ignore/index.js', 'node_modules/ignore/LICENSE-MIT')
SUSPICIOUS = re.compile(
    rb'-----BEGIN [^\r\n-]{0,50}PRIVATE KEY-----|\bBearer[ \t]+[\w./+=-]{12,}|'
    rb'\b(?:github_pat_|gh[pousr]_|sk-)[\w-]{15,}|\bAKIA[A-Z0-9]{16}|'
    rb'\bsourceMappingURL=|[a-z]+://[^\s@/]+:[^\s@/]+@'
)


def runtime(name):
    path = ROOT / name
    if path.resolve() != path or not path.is_file():
        raise ValueError('Missing or linked input: ' + name)
    raw = path.read_bytes().replace(b'\r\n', b'\n')
    if b'\0' in raw or str(ROOT).encode() in raw or SUSPICIOUS.search(raw):
        raise ValueError('Review potentially private content in ' + name)
    return raw


def xml(element):
    return ET.tostring(element, encoding='utf-8', xml_declaration=True) + b'\n'


def manifest(pkg):
    # Package layout follows Microsoft/vscode-vsce src/package.ts, toVsixManifest().
    root = ET.Element('PackageManifest', Version='2.0.0',
                      xmlns='http://schemas.microsoft.com/developer/vsx-schema/2011')
    meta = ET.SubElement(root, 'Metadata')
    ET.SubElement(meta, 'Identity', Language='zh-CN', Id=pkg['name'],
                  Version=pkg['version'], Publisher=pkg['publisher'])
    ET.SubElement(meta, 'DisplayName').text = pkg['displayName']
    ET.SubElement(meta, 'Description', {'xml:space': 'preserve'}).text = pkg['description']
    ET.SubElement(meta, 'Categories').text = ','.join(pkg['categories'])
    ET.SubElement(meta, 'License').text = 'extension/LICENSE.txt'
    props = ET.SubElement(meta, 'Properties')
    values = {
        'Engine': pkg['engines']['vscode'], 'ExtensionKind': ','.join(pkg['extensionKind']),
        'ExtensionDependencies': '', 'ExtensionPack': '', 'ExecutesCode': 'true',
    }
    for suffix, value in values.items():
        ET.SubElement(props, 'Property', Id='Microsoft.VisualStudio.Code.' + suffix, Value=value)
    target = ET.SubElement(root, 'Installation')
    ET.SubElement(target, 'InstallationTarget', Id='Microsoft.VisualStudio.Code')
    ET.SubElement(root, 'Dependencies')
    assets = ET.SubElement(root, 'Assets')
    ET.SubElement(assets, 'Asset', Type='Microsoft.VisualStudio.Code.Manifest',
                  Path='extension/package.json', Addressable='true')
    ET.SubElement(assets, 'Asset', Type='Microsoft.VisualStudio.Services.Content.Details',
                  Path='extension/README.md', Addressable='true')
    ET.SubElement(assets, 'Asset', Type='Microsoft.VisualStudio.Services.Content.License',
                  Path='extension/LICENSE.txt', Addressable='true')
    return xml(root)


def content_types():
    root = ET.Element('Types', xmlns='http://schemas.openxmlformats.org/package/2006/content-types')
    for ext, mime in [('js', 'text/javascript'), ('json', 'application/json'),
                      ('md', 'text/markdown'), ('txt', 'text/plain'), ('vsixmanifest', 'text/xml')]:
        ET.SubElement(root, 'Default', Extension=ext, ContentType=mime)
    ET.SubElement(root, 'Override', PartName='/extension/' + LIBRARY[1], ContentType='text/plain')
    return xml(root)


def build():
    package = runtime('package.json')
    pkg = json.loads(package)
    if pkg['name'] != 'dspark-code' or not re.fullmatch(r'\d+\.\d+\.\d+', pkg['version']):
        raise ValueError('Unexpected package identity')
    if pkg['main'] != './build/src/extension.js' or pkg['dependencies'] != {'ignore': '7.0.5'}:
        raise ValueError('Update the VSIX allowlist before changing entry point or dependencies')
    if pkg.get('enabledApiProposals') or pkg.get('__metadata'):
        raise ValueError('Proposed APIs or local install metadata are not allowed')
    config = pkg['contributes']['configuration']['properties']['dspark.config']
    if (config['default'] != {} or config['scope'] != 'machine' or
            config['properties']['baseUrl']['default'] != '' or 'default' in config['properties']['apiKey']):
        raise ValueError('The distributable must be unconfigured')
    if pkg.get('license') != 'MIT':
        raise ValueError('Check the license before packaging')
    entries = {
        '[Content_Types].xml': content_types(),
        'extension.vsixmanifest': manifest(pkg),
        'extension/package.json': package,
        'extension/LICENSE.txt': runtime('LICENSE'),
        'extension/README.md': runtime('README.md'),
    }
    runtime_files = [f'build/src/{name}.js' for name in MODULES] + list(LIBRARY)
    for name in runtime_files:
        entries['extension/' + name] = runtime(name)

    # No zlib or timestamps from the host. Normalize UNIX metadata even on Windows.
    stream = BytesIO()
    with ZipFile(stream, 'w') as archive:
        for name, data in sorted(entries.items()):
            info = ZipInfo(name, (1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compress_type=ZIP_STORED)
    with ZipFile(stream) as archive:
        if archive.namelist() != sorted(entries) or archive.testzip() is not None:
            raise ValueError('Invalid VSIX')
        for name in ('[Content_Types].xml', 'extension.vsixmanifest'):
            ET.fromstring(archive.read(name))
    dist = ROOT / 'dist'
    dist.mkdir(exist_ok=True)
    output = dist / f"{pkg['name']}-{pkg['version']}.vsix"
    inventory = dist / 'CONTENTS.txt'
    checksums = dist / 'SHA256SUMS'
    if any(path.is_symlink() for path in (dist, output, inventory, checksums)):
        raise ValueError('Refusing to overwrite a symlink')
    payload = stream.getvalue()
    output.write_bytes(payload)
    lines = [f'{sha256(payload).hexdigest()}  {output.name}']
    lines.extend(f'{sha256(data).hexdigest()}  {name}' for name, data in sorted(entries.items()))
    inventory.write_bytes(('\n'.join(lines) + '\n').encode('utf-8'))
    checksums.write_bytes((lines[0] + '\n' + sha256(inventory.read_bytes()).hexdigest()
                           + '  CONTENTS.txt\n').encode('utf-8'))
    print(lines[0])
    print(f'{len(entries)} files, {len(payload)} bytes. SHA-256 inventory: {inventory.name}')


if __name__ == '__main__':
    build()
