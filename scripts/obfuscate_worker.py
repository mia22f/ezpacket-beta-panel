#!/usr/bin/env python3
"""Wrap a plain EZPacket-style Cloudflare Worker using its Base64/XOR format.

The embedded Worker source is Base64-encoded, decoded at runtime, and passed to
new Function. Native module imports stay static and are injected as parameters.
Each build gets fresh XOR keys and wrapper names.
"""
from __future__ import annotations

import argparse
import base64
import re
import secrets
import sys
from pathlib import Path

IMPORT_RE = re.compile(
    r"^\s*import\s*\{\s*connect\s*\}\s*from\s*[\"']cloudflare:sockets[\"']\s*;?",
    re.MULTILINE,
)
NODE_CRYPTO_IMPORT_RE = re.compile(
    r"^\s*import\s*\{\s*scrypt\s+as\s+nodeScrypt\s*\}\s*from\s*[\"']node:crypto[\"']\s*;?",
    re.MULTILINE,
)
EXPORT_RE = re.compile(r"export\s+default\s*\{")
VERSION_RE = re.compile(r"(?:const|let|var)\s+CURRENT_VERSION\s*=\s*(['\"])([0-9.]+)\1")
FIX_RE = re.compile(r"(?:const|let|var)\s+UPDATE_FIX\s*=\s*(['\"])([^'\"]+)\1")


def _read_utf8(path: Path) -> str:
    with path.open("r", encoding="utf-8", newline="") as stream:
        return stream.read()


def _write_utf8(path: Path, content: str) -> None:
    with path.open("w", encoding="utf-8", newline="") as stream:
        stream.write(content)


def _fresh_name(used: set[str]) -> str:
    while True:
        name = "_" + secrets.token_hex(3)
        if name not in used:
            used.add(name)
            return name


def _js_code_units(text: str) -> list[int]:
    """Match JS Array.from(text).map(c => c.charCodeAt(0)) for XOR metadata."""
    units: list[int] = []
    for char in text:
        encoded = char.encode("utf-16-le", errors="surrogatepass")
        units.append(encoded[0] | (encoded[1] << 8))
    return units


def _xor_array(text: str, key: int) -> str:
    return ",".join(str(unit ^ key) for unit in _js_code_units(text))


def _make_wrapper(source: str) -> str:
    code = source

    version_match = VERSION_RE.search(code)
    fix_match = FIX_RE.search(code)
    version = version_match.group(2) if version_match else "2.4.4"
    update_fix = fix_match.group(2) if fix_match else "constsCURRENT_VERSION='d.d.d'"

    # Keep native imports static, inject their values into the wrapper function,
    # and convert the default export object into a local return value.
    import_match = IMPORT_RE.search(code)
    if import_match:
        code = code[:import_match.start()] + code[import_match.end():]
    crypto_import_match = NODE_CRYPTO_IMPORT_RE.search(code)
    if crypto_import_match:
        code = code[:crypto_import_match.start()] + code[crypto_import_match.end():]
    if re.search(r"^\s*import\s", code, re.MULTILINE):
        raise ValueError("Input contains an unsupported external import.")
    export_match = EXPORT_RE.search(code)
    if not export_match:
        raise ValueError("Input must contain an `export default { ... }` Worker export.")
    code = code[:export_match.start()] + "const __WORKER_EXPORT__ = {" + code[export_match.end():]
    code += "\nreturn __WORKER_EXPORT__;"

    # The original wrapper uses two XOR-encoded metadata arrays. Random keys and
    # randomized locals make the wrapper a fresh variant without changing payload.
    key1 = secrets.randbelow(255) + 1
    key2 = secrets.randbelow(255) + 1
    names: set[str] = set()
    xor_name_1, xor_name_2, raw_name, bytes_name, text_name, worker_name = (
        _fresh_name(names) for _ in range(6)
    )

    payload = base64.b64encode(code.encode("utf-8")).decode("ascii")
    imports = 'import { connect } from "cloudflare:sockets";\r\n'
    function_parameters = '"connect"'
    function_arguments = "connect"
    if crypto_import_match:
        imports += 'import { scrypt as nodeScrypt } from "node:crypto";\r\n'
        function_parameters += ',"nodeScrypt"'
        function_arguments += ",nodeScrypt"
    return imports + (
        f"var {xor_name_1}=[{_xor_array(version, key1)}].map(v=>v^{key1});"
        f"var {xor_name_2}=[{_xor_array(update_fix, key2)}].map(v=>v^{key2});\r\n"
        f'var {raw_name}=atob("{payload}");'
        f"var {bytes_name}=new Uint8Array({raw_name}.length);"
        f"for(var i=0;i<{raw_name}.length;i++){bytes_name}[i]={raw_name}.charCodeAt(i);\r\n"
        f'var {text_name}=new TextDecoder("utf-8").decode({bytes_name});\r\n'
        f"var {worker_name}=new Function({function_parameters},{text_name})({function_arguments});\r\n"
        f"export default {worker_name};\r\n"
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="بسته‌بندی Worker با روش EZPacket و ساخت یک نسخهٔ تازه در هر اجرا."
    )
    parser.add_argument("input", type=Path, help="فایل JavaScript اصلی Worker")
    parser.add_argument(
        "-o", "--output", type=Path,
        help="مسیر خروجی (پیش‌فرض: <نام‌فایل>.obfuscated.js کنار ورودی)",
    )
    args = parser.parse_args(argv)

    source_path = args.input.expanduser().resolve()
    output_path = (
        args.output.expanduser().resolve()
        if args.output
        else source_path.with_name(source_path.stem + ".obfuscated.js")
    )
    if source_path == output_path:
        parser.error("فایل خروجی نباید فایل ورودی را بازنویسی کند.")
    if not source_path.is_file():
        parser.error(f"فایل ورودی پیدا نشد: {source_path}")

    try:
        wrapped = _make_wrapper(_read_utf8(source_path))
        output_path.parent.mkdir(parents=True, exist_ok=True)
        _write_utf8(output_path, wrapped)
    except (OSError, UnicodeError, ValueError) as exc:
        print(f"خطا: {exc}", file=sys.stderr)
        return 1

    print(f"خروجی ساخته شد: {output_path} ({len(wrapped.encode('utf-8')):,} بایت)")
    print("این اجرا کلیدهای XOR و نام‌های wrapper تازه‌ای تولید کرد.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
