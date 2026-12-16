"""Verify the exported app and both extensions before sending the IPA to Apple."""
import os
import plistlib
import subprocess
import sys
from pathlib import Path

from profiles import TARGETS, TEAM


def check(condition, message):
    if not condition:
        raise ValueError(message)


apps = list((Path(sys.argv[1]) / 'Payload').glob('*.app'))
check(len(apps) == 1, 'Expected one app')
app = apps[0]
bundles = [app, *(app / 'PlugIns').glob('*.appex')]
expected = set(TARGETS.values())
for bundle in bundles:
    info = plistlib.loads((bundle / 'Info.plist').read_bytes())
    identifier = info['CFBundleIdentifier']
    check(identifier in expected, f'Unexpected bundle: {identifier}')
    expected.remove(identifier)
    check(info['CFBundleVersion'] == os.environ['BUILD']
          and info['CFBundleShortVersionString'] == os.environ['VERSION'], 'Version mismatch')
    subprocess.run(['codesign', '--verify', '--strict', '--deep', bundle], check=True)
    signer = subprocess.check_output(['codesign', '-dvv', bundle], stderr=subprocess.STDOUT)
    check(b'Authority=Apple Distribution:' in signer, 'Expected Apple Distribution')
    ent = plistlib.loads(subprocess.check_output(['codesign', '-d', '--entitlements', '-', '--xml', bundle]))
    check(not ent.get('get-task-allow') and ent.get('application-identifier') == f'{TEAM}.{identifier}',
          'Invalid distribution entitlements')
check(not expected, 'Missing extension')
info = plistlib.loads((app / 'Info.plist').read_bytes())
check(bool(info.get('TFInternalTestingOnly')) == (os.environ['AUDIENCE'] == 'internal'),
      'Incorrect TestFlight audience')
check(info.get('ITSAppUsesNonExemptEncryption') is False, 'Check export compliance')
manifest = Path('apps/ios/YunleTodo/Resources/PrivacyInfo.xcprivacy')
check(plistlib.loads((app / manifest.name).read_bytes()) == plistlib.loads(manifest.read_bytes()),
      'Privacy manifest mismatch')
