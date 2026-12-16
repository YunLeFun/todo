"""Vendor the shared SwiftPM package for standalone Apple builds."""
from pathlib import Path
import shutil

root = Path(__file__).resolve().parents[1]
source = root.parent / "apps.yunle.fun/apps/ios/SupportKit"
target = root / "apps/apple/YunleFeedback"
for name in ("store-symbols.sh", "symbols-recipient.pem"):
    (target / "Tools").mkdir(exist_ok=True)
    shutil.copyfile(source / "Tools" / name, target / "Tools" / name)
for package in (source, source / "YunleDiagnostics"):
    files = [package / "Package.swift", *package.glob("Sources/**/*.swift"), *package.glob("Tests/**/*.swift")]
    for item in files:
        dest = target / item.relative_to(source)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(item, dest)
