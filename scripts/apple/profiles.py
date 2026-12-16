"""Install only App Store profiles for the three YunTodo targets on a hosted runner."""
import base64
import os
import plistlib
import subprocess
import uuid
from pathlib import Path

TEAM = 'QT792GAY4C'
TARGETS = {'APP': 'fun.yunle.todo', 'WIDGETS': 'fun.yunle.todo.widgets', 'SHARE': 'fun.yunle.todo.share'}


def install():
    dest = Path.home() / 'Library/Developer/Xcode/UserData/Provisioning Profiles'
    dest.mkdir(parents=True, exist_ok=True)
    profiles = {}
    for target, bundle in TARGETS.items():
        data = base64.b64decode(os.environ[f'{target}_PROFILE_BASE64'], validate=True)
        profile = plistlib.loads(subprocess.check_output(['security', 'cms', '-D'], input=data))
        entitlements = profile['Entitlements']
        if ('ProvisionedDevices' in profile or profile.get('ProvisionsAllDevices')
                or entitlements.get('get-task-allow')
                or entitlements['application-identifier'] != f'{TEAM}.{bundle}'):
            raise ValueError(f'Expected an App Store profile for {bundle}')
        identifier = str(uuid.UUID(profile["UUID"]))
        profiles[bundle] = identifier
        (dest / f'{identifier}.mobileprovision').write_bytes(data)
        with open(os.environ['GITHUB_ENV'], 'a') as env:
            print(f'{target}_UUID={identifier}', file=env)
    options = dict(method='app-store-connect', destination='export', teamID=TEAM,
                   signingStyle='manual', signingCertificate='Apple Distribution',
                   provisioningProfiles=profiles, manageAppVersionAndBuildNumber=False,
                   testFlightInternalTestingOnly=os.environ['AUDIENCE'] == 'internal',
                   uploadSymbols=True)
    (Path(os.environ['RUNNER_TEMP']) / 'signing/export.plist').write_bytes(plistlib.dumps(options))


if __name__ == '__main__':
    install()
