"""仓库工具脚本单测（build.py 关键纯函数 / tools/prune_publish.py）。

可在有 pytest 的环境（CI connectors 作业）或用标准库运行：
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
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))


def _load(module_name: str, rel_path: str):
    spec = importlib.util.spec_from_file_location(module_name, REPO_ROOT / rel_path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    spec.loader.exec_module(module)
    return module


build = _load("haoyue_build_script", "build.py")
prune = _load("haoyue_prune_publish", "tools/prune_publish.py")


def _write(path: Path, text: str = "x") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


class BuildVersionTests(unittest.TestCase):
    def test_next_patch_version_bumps_patch(self) -> None:
        self.assertEqual(build.next_patch_version("1.3.48"), "1.3.49")
        self.assertEqual(build.next_patch_version("2.0.9"), "2.0.10")

    def test_next_patch_version_rejects_invalid(self) -> None:
        with self.assertRaises(build.BuildError):
            build.next_patch_version("1.3")
        with self.assertRaises(build.BuildError):
            build.next_patch_version("v1.3.48-beta")


class BuildCleanupTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self._saved_globals = (
            build.BUILDER_OUTPUT, build._BUILDER_OUTPUT_RESOLVED, build._BUILDER_OUTPUT_EXTERNAL,
            build.PUBLISH_DIR, build._PUBLISH_DIR_RESOLVED, build._PUBLISH_DIR_EXTERNAL,
        )
        # workspace_path 只放行仓库内路径或显式配置的外部输出目录：把临时目录登记为外部输出根
        build.configure_output_dirs(str(self.root / "haoyue-out"), str(self.root / "publish"))

    def tearDown(self) -> None:
        (build.BUILDER_OUTPUT, build._BUILDER_OUTPUT_RESOLVED, build._BUILDER_OUTPUT_EXTERNAL,
         build.PUBLISH_DIR, build._PUBLISH_DIR_RESOLVED, build._PUBLISH_DIR_EXTERNAL) = self._saved_globals
        self._tmp.cleanup()

    def test_cleanup_keeps_publish_nested_under_builder_output(self) -> None:
        builder = self.root / "haoyue-out"
        publish = builder / "publish"
        _write(publish / "Haoyue-Setup-1.3.48-win-x64.exe")
        _write(publish / "Haoyue-win-x64" / "Haoyue.exe")
        _write(builder / "win-unpacked" / "Haoyue.exe")
        _write(builder / "builder-debug.yml", "debug: true")

        build.cleanup_builder_output(builder, publish)

        self.assertTrue((publish / "Haoyue-Setup-1.3.48-win-x64.exe").is_file())
        self.assertTrue((publish / "Haoyue-win-x64" / "Haoyue.exe").is_file())
        self.assertFalse((builder / "win-unpacked").exists())
        self.assertFalse((builder / "builder-debug.yml").exists())

    def test_cleanup_removes_builder_output_when_publish_is_sibling(self) -> None:
        builder = self.root / "haoyue-out"
        publish = self.root / "publish"
        _write(builder / "win-unpacked" / "Haoyue.exe")
        _write(publish / "keep.txt")

        build.cleanup_builder_output(builder, publish)

        self.assertFalse(builder.exists())
        self.assertTrue((publish / "keep.txt").is_file())

    def test_cleanup_keeps_everything_when_publish_equals_builder(self) -> None:
        builder = self.root / "haoyue-out" / "same"
        _write(builder / "artifact.zip")

        build.cleanup_builder_output(builder, builder)

        self.assertTrue((builder / "artifact.zip").is_file())

    def test_remove_directory_retries_on_permission_error(self) -> None:
        target = self.root / "haoyue-out" / "locked"
        target.mkdir(parents=True)
        with mock.patch.object(build.shutil, "rmtree", side_effect=[PermissionError("locked"), None]) as rmtree, \
                mock.patch.object(build.time, "sleep") as sleep:
            build.remove_directory(target)
        self.assertEqual(rmtree.call_count, 2)
        sleep.assert_called_once()


class ReleaseAssetsTests(unittest.TestCase):
    def test_build_script_disables_electron_builder_publish_and_copies_update_metadata(self) -> None:
        source = (REPO_ROOT / "build.py").read_text(encoding="utf-8")
        self.assertGreaterEqual(source.count('"never"'), 2)
        self.assertIn('latest.yml', source)
        self.assertIn('.blockmap', source)
        workflow = (REPO_ROOT / ".github" / "workflows" / "release.yml").read_text(encoding="utf-8")
        self.assertIn("latest.yml", workflow)
        self.assertIn("*.blockmap", workflow)


class OutputDirConfigTests(unittest.TestCase):
    def test_configure_output_dirs_overrides_env_and_allows_external_paths(self) -> None:
        saved = (
            build.BUILDER_OUTPUT, build._BUILDER_OUTPUT_RESOLVED, build._BUILDER_OUTPUT_EXTERNAL,
            build.PUBLISH_DIR, build._PUBLISH_DIR_RESOLVED, build._PUBLISH_DIR_EXTERNAL,
        )

        def restore() -> None:
            (build.BUILDER_OUTPUT, build._BUILDER_OUTPUT_RESOLVED, build._BUILDER_OUTPUT_EXTERNAL,
             build.PUBLISH_DIR, build._PUBLISH_DIR_RESOLVED, build._PUBLISH_DIR_EXTERNAL) = saved

        self.addCleanup(restore)
        with tempfile.TemporaryDirectory() as tmp:
            builder = Path(tmp) / "out"
            publish = builder / "publish"
            build.configure_output_dirs(str(builder), str(publish))
            self.assertEqual(build.BUILDER_OUTPUT, builder)
            self.assertEqual(build.PUBLISH_DIR, publish)
            self.assertTrue(build._BUILDER_OUTPUT_EXTERNAL)
            self.assertTrue(build._PUBLISH_DIR_EXTERNAL)
            # 外部目录必须被 workspace_path 放行，否则重置/清理会抛 BuildError
            self.assertEqual(build.workspace_path(publish), publish.resolve())


class PrunePublishTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.publish = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _make_versions(self, versions: list[str]) -> None:
        for version in versions:
            _write(self.publish / version / "marker.txt", version)

    def test_select_obsolete_keeps_latest_n_and_ignores_other_entries(self) -> None:
        self._make_versions(["v1.3.9", "v1.3.10", "v1.3.34", "v1.3.47", "v1.3.48"])
        _write(self.publish / "notes.txt", "keep me")
        (self.publish / "backups").mkdir()

        obsolete = prune.select_obsolete(self.publish, keep=3)

        self.assertEqual([p.name for p in obsolete], ["v1.3.9", "v1.3.10"])

    def test_prune_preview_does_not_delete_and_apply_deletes(self) -> None:
        self._make_versions(["v1.0.0", "v1.0.1", "v1.0.2", "v1.0.3"])

        preview = prune.prune(self.publish, keep=2, apply=False)
        self.assertEqual([p.name for p in preview], ["v1.0.0", "v1.0.1"])
        self.assertTrue((self.publish / "v1.0.0").exists())

        deleted = prune.prune(self.publish, keep=2, apply=True)
        self.assertEqual([p.name for p in deleted], ["v1.0.0", "v1.0.1"])
        self.assertFalse((self.publish / "v1.0.0").exists())
        self.assertFalse((self.publish / "v1.0.1").exists())
        self.assertTrue((self.publish / "v1.0.2").is_dir())
        self.assertTrue((self.publish / "v1.0.3").is_dir())

    def test_keep_zero_rejects_negative(self) -> None:
        with self.assertRaises(ValueError):
            prune.select_obsolete(self.publish, keep=-1)


if __name__ == "__main__":
    unittest.main()