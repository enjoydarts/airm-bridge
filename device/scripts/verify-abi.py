#!/usr/bin/env python3
"""Check project-built ELF files against the declared CGS2 ABI ceilings."""

import os
import re
import subprocess
import sys

LIMITS = {
    "GLIBC_": (2, 29),
    "GLIBCXX_": (3, 4, 28),
    "CXXABI_": (1, 3, 12),
}


def output(*command):
    return subprocess.check_output(command, universal_newlines=True)


def check(artifact):
    header = output("readelf", "--file-header", "--wide", artifact)
    for pattern in (r"Class:\s+ELF64", r"Data:.*little endian", r"Machine:\s+AArch64"):
        if not re.search(pattern, header):
            raise ValueError("{}: ELF header does not match {}".format(artifact, pattern))

    dynamic = output("readelf", "--dynamic", "--wide", artifact)
    if re.search(r"\((?:RPATH|RUNPATH)\)", dynamic):
        raise ValueError("{}: unexpected embedded library search path".format(artifact))
    needed = re.findall(r"Shared library: \[([^\]]+)\]", dynamic)
    if not needed:
        raise ValueError("{}: expected dynamically linked ELF".format(artifact))
    print("{}: ELF64 little-endian AArch64; NEEDED {}".format(artifact, ", ".join(needed)))

    versions = output("readelf", "--version-info", "--wide", artifact)
    _, found, needs = versions.partition("Version needs section")
    if not found:
        raise ValueError("{}: missing version requirements".format(artifact))
    names = set(re.findall(r"Name: (\S+)", needs))
    for prefix, ceiling in LIMITS.items():
        required = []
        for name in sorted(names):
            if name.startswith(prefix):
                suffix = name[len(prefix):]
                if not re.fullmatch(r"\d+(?:\.\d+)+", suffix):
                    raise ValueError("{}: unsupported ABI symbol version {}".format(artifact, name))
                version = tuple(int(part) for part in suffix.split("."))
                if version > ceiling:
                    raise ValueError("{}: {} exceeds {}".format(artifact, name, ceiling))
                required.append(version)
        maximum = ".".join(map(str, max(required))) if required else "none"
        print("  {} maximum {}".format(prefix.rstrip("_"), maximum))
    qt = {name for name in names if name.startswith("Qt_")}
    if qt.difference({"Qt_5"}):
        raise ValueError("{}: unexpected Qt versions {}".format(artifact, sorted(qt)))

    ld = output("/lib/ld-linux-aarch64.so.1", "--list", os.path.abspath(artifact))
    if "not found" in ld:
        raise ValueError("{}: unresolved dependency".format(artifact))
    print("  container loader resolved all dependencies")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Usage: verify-abi.py ELF [ELF ...]")
    for path in sys.argv[1:]:
        check(path)
