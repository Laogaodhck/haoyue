"""version.py 统一版本号的单测：含 Rust/Tauri 壳两个版本源的读取与写回。

运行方式：
    python -m pytest tools/tests -q
    python -m unittest discover -s tools/tests -v
"""
from __future__ import annotations

import importlib.util
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_version_module():
    spec = importlib.util.spec_from_file_location("haoyue_version_under_test", REPO_ROOT / "version.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


version = _load_version_module()


class RepoVersionSourceTests(unittest.TestCase):
    def test_repo_version_sources_are_consistent_and_include_rust_shell(self) -> None:
        files = version.version_files()
        self.assertIn(version.TAURI_CONF, files)
        self.assertIn(version.TAURI_CARGO, files)
        current = version.unified_version()
        self.assertRegex(current, version.VERSION_PATTERN)
        for path in files:
            self.assertEqual(version.read_file_version(path), current, str(path.relative_to(REPO_ROOT)))


class SetAllVersionsTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.root = root
        self.files = {
            "banner": root / "haoyue_cli/Ui/Banner.cs",
            "package": root / "haoyue_desktop/package.json",
            "tauri_conf": root / "haoyue_desktop/src-tauri/tauri.conf.json",
            "cargo": root / "haoyue_desktop/src-tauri/Cargo.toml",
            "api_version": root / "haoyue_runtime/Providers/ApiVersionContract.cs",
        }
        contents = {
            "banner": 'namespace Haoyue;\npublic static class Banner {\n    public const string Version = "1.0.0";\n}\n',
            "package": (
                '{\n  "name": "haoyue-desktop",\n  "version": "1.0.0",\n'
                '  "optionalDependencies": {\n    "haoyue-cli-win-x64": "1.0.0"\n  }\n}\n'
            ),
            "tauri_conf": (
                '{\n  "$schema": "https://schema.tauri.app/config/2",\n  "productName": "Haoyue",\n'
                '  "version": "1.0.0",\n  "identifier": "com.hoilai.haoyue"\n}\n'
            ),
            "cargo": (
                '[package]\nname = "haoyue-desktop"\nversion = "1.0.0"\nedition = "2021"\n\n'
                '[dependencies]\ntauri = { version = "2.13.1", features = ["tray-icon"] }\n'
            ),
            "api_version": 'namespace Haoyue;\npublic static class ApiVersionContract {\n    public const string ProductVersion = "1.0.0";\n}\n',
        }
        for key, path in self.files.items():
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents[key], encoding="utf-8")
        self._patches = mock.patch.multiple(
            version,
            REPO_ROOT=root,
            BANNER_FILE=self.files["banner"],
            DESKTOP_PACKAGE=self.files["package"],
            STAGING_PACKAGES_ROOT=root / "packaging/npm/staging/packages",
            API_VERSION_FILE=self.files["api_version"],
            TAURI_CONF=self.files["tauri_conf"],
            TAURI_CARGO=self.files["cargo"],
        )
        self._patches.start()

    def tearDown(self) -> None:
        self._patches.stop()
        self._tmp.cleanup()

    def test_set_all_updates_rust_shell_sources_without_touching_cargo_dependencies(self) -> None:
        changed = version.set_all("2.3.4")

        self.assertEqual(len(changed), 5)
        self.assertEqual(version.unified_version(), "2.3.4")
        self.assertTrue(version.report())

        cargo = self.files["cargo"].read_text(encoding="utf-8")
        self.assertIn('version = "2.3.4"', cargo)
        # 依赖项的版本号带缩进，绝不能被版本同步误改。
        self.assertIn('tauri = { version = "2.13.1", features = ["tray-icon"] }', cargo)

        tauri_conf = self.files["tauri_conf"].read_text(encoding="utf-8")
        self.assertIn('"version": "2.3.4"', tauri_conf)
        self.assertIn('"$schema": "https://schema.tauri.app/config/2"', tauri_conf)

        package = self.files["package"].read_text(encoding="utf-8")
        self.assertIn('"version": "2.3.4"', package)
        self.assertIn('"haoyue-cli-win-x64": "2.3.4"', package)

    def test_set_all_rejects_non_semver_versions(self) -> None:
        with self.assertRaises(version.VersionError):
            version.set_all("v2.3.4-beta")

    def test_unified_version_reports_mismatch_against_rust_shell(self) -> None:
        cargo = self.files["cargo"].read_text(encoding="utf-8")
        self.files["cargo"].write_text(cargo.replace('version = "1.0.0"', 'version = "9.9.9"', 1), encoding="utf-8")
        with self.assertRaises(version.VersionError):
            version.unified_version()


if __name__ == "__main__":
    sys.exit(unittest.main())