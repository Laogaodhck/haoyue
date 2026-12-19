#!/usr/bin/env python3
"""清理 publish/ 下过期的历史版本目录（按语义化版本排序，默认保留最新 N 个版本）。

publish/ 被 .gitignore 忽略，长期发版会持续堆积（每个 Windows 版本约 2 GB）。
日常用法：
  python tools/prune_publish.py                    # 预览（保留最新 3 个版本，不删除）
  python tools/prune_publish.py --keep 5 --apply   # 真正删除，保留最新 5 个
只处理形如 v1.3.48 的版本目录；其它文件与非版本目录一律不动。
"""
from __future__ import annotations

import argparse
import re
import shutil
from pathlib import Path

VERSION_DIR_RE = re.compile(r"^v(\d+)\.(\d+)\.(\d+)$")
REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_PUBLISH_DIR = REPO_ROOT / "publish"


def parse_version_dir(name: str) -> tuple[int, int, int] | None:
    match = VERSION_DIR_RE.match(name)
    if not match:
        return None
    return tuple(int(part) for part in match.groups())  # type: ignore[return-value]


def list_version_dirs(publish_dir: Path) -> list[Path]:
    if not publish_dir.is_dir():
        return []
    dirs = [p for p in publish_dir.iterdir() if p.is_dir() and parse_version_dir(p.name) is not None]
    return sorted(dirs, key=lambda p: parse_version_dir(p.name) or (0, 0, 0))


def select_obsolete(publish_dir: Path, keep: int) -> list[Path]:
    if keep < 0:
        raise ValueError("keep 不能为负数")
    dirs = list_version_dirs(publish_dir)
    return dirs[: max(0, len(dirs) - keep)]


def prune(publish_dir: Path, keep: int, apply: bool = False) -> list[Path]:
    obsolete = select_obsolete(publish_dir, keep)
    for path in obsolete:
        if apply:
            shutil.rmtree(path)
    return obsolete


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="清理 publish/ 下过期的历史版本目录（默认只预览）。")
    parser.add_argument("--publish-dir", default=str(DEFAULT_PUBLISH_DIR), help="publish 根目录（默认仓库内 publish/）")
    parser.add_argument("--keep", type=int, default=3, help="保留最新多少个版本目录（默认 3）")
    parser.add_argument("--apply", action="store_true", help="真正删除；省略时为预览模式")
    args = parser.parse_args(argv)

    publish_dir = Path(args.publish_dir)
    obsolete = prune(publish_dir, args.keep, apply=args.apply)
    if not obsolete:
        print(f"无需清理：{publish_dir} 下的版本目录数量不超过 --keep {args.keep}")
        return 0
    verb = "已删除" if args.apply else "将删除"
    for path in obsolete:
        print(f"{verb} {path.name}")
    if not args.apply:
        print("\n预览模式：确认无误后加 --apply 才会真正删除。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())