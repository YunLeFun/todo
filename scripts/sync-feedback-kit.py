"""Vendor the shared SwiftPM package for standalone Apple builds."""
from pathlib import Path
import shutil

root = Path(__file__).resolve().parents[1]
source = root.parent / "apps.yunle.fun/apps/ios/SupportKit"
target = root / "apps/apple/YunleFeedback"
for item in [source / "Package.swift", *source.glob("Sources/**/*.swift"), *source.glob("Tests/**/*.swift")]:
    dest = target / item.relative_to(source)
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(item, dest)
