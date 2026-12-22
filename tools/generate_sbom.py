#!/usr/bin/env python3
"""生成 CycloneDX 1.5 JSON SBOM（覆盖 NuGet / Rust Cargo / 桌面端 pnpm 三套依赖）。

只依赖 Python 标准库，输入均来自仓库内已提交的锁文件：
- **/packages.lock.json（NuGet 锁定模式）
- haoyue_desktop/src-tauri/Cargo.lock
- haoyue_desktop/pnpm-lock.yaml
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import json
import re
import sys
import tomllib
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent.parent


def read_version() -> str:
    pkg = json.loads((ROOT / "haoyue_desktop" / "package.json").read_text(encoding="utf-8"))
    return str(pkg.get("version", "0.0.0"))


def parse_pnpm_lock(path: Path):
    components = {}
    in_packages = False
    for line in path.read_text(encoding="utf-8").splitlines():
        if line == "packages:":
            in_packages = True
            continue
        if in_packages and line and not line.startswith(" "):
            break
        if not in_packages:
            continue
        match = re.match(r"^  '?([^':]+@[^':]+)'?:\s*$", line)
        if not match:
            continue
        key = match.group(1)
        if key.startswith("file:"):
            continue
        name, _, version = key.rpartition("@")
        if not name or not version:
            continue
        # pnpm 9+ 的 packages 键不带 peer 后缀；若出现括号形式则去掉。
        version = version.split("(", 1)[0]
        components[(name, version)] = {
            "type": "library",
            "name": name,
            "version": version,
            "purl": f"pkg:npm/{quote(name, safe='@/')}@{quote(version, safe='')}",
        }
    return components


def parse_cargo_lock(path: Path):
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    components = {}
    for pkg in data.get("package", []):
        name = pkg.get("name")
        version = pkg.get("version")
        source = pkg.get("source", "")
        if not name or not version or not source:
            # 本地 workspace 包（haoyue-desktop）不作为第三方组件。
            continue
        components[(name, version)] = {
            "type": "library",
            "name": name,
            "version": version,
            "purl": f"pkg:cargo/{quote(name, safe='')}@{quote(version, safe='')}",
        }
    return components


def walk_nuget(node, out: dict):
    if isinstance(node, dict):
        resolved = node.get("resolved")
        if isinstance(resolved, str) and node.get("type") in ("Direct", "Transitive", "CentralTransitive"):
            return resolved
        for value in node.values():
            walk_nuget(value, out)
    elif isinstance(node, list):
        for value in node:
            walk_nuget(value, out)


def parse_nuget_locks(root: Path):
    components = {}
    for path in sorted(root.rglob("packages.lock.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        deps = data.get("dependencies", {})
        for framework in deps.values():
            if not isinstance(framework, dict):
                continue
            for name, info in framework.items():
                if not isinstance(info, dict):
                    continue
                resolved = info.get("resolved")
                if not isinstance(resolved, str):
                    continue
                components[(name, resolved)] = {
                    "type": "library",
                    "name": name,
                    "version": resolved,
                    "purl": f"pkg:nuget/{quote(name, safe='.')}@{quote(resolved, safe='')}",
                }
    return components


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default=str(ROOT / "sbom.cdx.json"))
    args = parser.parse_args()

    components = {}
    components.update(parse_pnpm_lock(ROOT / "haoyue_desktop" / "pnpm-lock.yaml"))
    components.update(
        parse_cargo_lock(ROOT / "haoyue_desktop" / "src-tauri" / "Cargo.lock")
    )
    components.update(parse_nuget_locks(ROOT))

    timestamp = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    version = read_version()
    bom = {
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "version": 1,
        "metadata": {
            "timestamp": timestamp,
            "tools": [{"vendor": "Haoyue", "name": "generate_sbom.py", "version": "1"}],
            "component": {
                "type": "application",
                "name": "haoyue",
                "version": version,
                "purl": f"pkg:github/Laogaodhck/haoyue@{version}",
            },
        },
        "components": [components[key] for key in sorted(components)],
    }
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(bom, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"generated {output} ({len(bom['components'])} components)")
    return 0


if __name__ == "__main__":
    sys.exit(main())