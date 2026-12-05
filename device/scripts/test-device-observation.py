#!/usr/bin/env python3
"""Exercise the device observation policy with a synthetic executable and metadata."""

import hashlib
import os
import pathlib
import select
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time


PATHS = {
    b"/daily/locate", b"/daily/searchCity", b"/daily/weatherNow",
    b"/daily/hourlyForecasts", b"/daily/dailyForecasts",
}
DELEGATED = b"15 requests delegated unchanged\n"


def check_repeatable_build():
    with tempfile.TemporaryDirectory() as scratch:
        root = pathlib.Path(scratch)
        source = root / "device" / "hook"
        source.mkdir(parents=True)
        for pattern in ("Makefile", "*.cpp", "*.h", "*.map"):
            for path in pathlib.Path.cwd().glob(pattern):
                shutil.copyfile(path, source / path.name)
        digest = hashlib.sha256(b"AirM-Bridge synthetic executable").hexdigest()
        output = root / "build-output" / "device-observer"
        observer = output / "libairm-device-observe.so"
        builds = []
        for _ in range(2):
            subprocess.run(["make", "observe-device"], cwd=source, check=True, timeout=20,
                           env={**os.environ, "AIRM_DEVICE_STOCK_SHA256": digest})
            builds.append(hashlib.sha256(observer.read_bytes()).digest())
            assert stat.S_IMODE(observer.stat().st_mode) == 0o600
            assert list(output.iterdir()) == [observer]
        assert builds[0] == builds[1], "The device observer changed across identical builds"
        print("Device observer: identical ELF across two builds")


def boot_ms():
    # The lab image's Python 3.6 omits the Linux CLOCK_BOOTTIME name.
    return int(time.clock_gettime(getattr(time, "CLOCK_BOOTTIME", 7)) * 1000)


def compile_observer(work, permit_dir):
    executable = work / "synthetic-application"
    executable.write_bytes(pathlib.Path("airm-unmarked").read_bytes())
    executable.chmod(0o775)
    digest = hashlib.sha256(executable.read_bytes()).hexdigest()
    firmware = work / "os-release"
    firmware.write_bytes(b"CLEARGRASS_VERSION=4.5.6_0175\n")
    firmware.chmod(0o664)
    library = work / "libairm-device-observe.so"
    compiler = shlex.split(os.environ.get("CXX", "c++"))
    options = subprocess.check_output(["pkg-config", "--cflags", "--libs", "Qt5Network"],
                                      universal_newlines=True).split()
    subprocess.run(compiler + [
        "-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared", "-pthread",
        "-DAIRM_DEVICE_OBSERVATION",
        '-DAIRM_DEVICE_STOCK_SHA256="' + digest + '"',
        '-DAIRM_OBSERVE_EXECUTABLE="' + str(executable) + '"',
        '-DAIRM_OBSERVE_FIRMWARE="' + str(firmware) + '"',
        '-DAIRM_OBSERVE_DIRECTORY="' + str(permit_dir) + '"',
        "observe.cpp", "observation-gate.cpp", "compatibility-path.cpp",
        "-Wl,-z,defs", "-Wl,--version-script=observe.map", "-o", str(library),
    ] + options + ["-ldl"], check=True, timeout=20)
    return executable, firmware, library


def launch(executable, library, permit_dir, *, model="CGS2", seconds=20, for_other_pid=False, twice=False):
    command = (
        'umask 077\n'
        'if [ "$5" = yes ]; then pid=1; else pid=$$; fi\n'
        'printf "airm-bridge-observe-v1\\nmodel %s\\npid %s\\nexpires_ms %s\\n" "$3" "$pid" "$4" > "$2/permit"\n'
        'export LD_PRELOAD="$6"\n'
        'if [ "$7" = yes ]; then exec "$1" --check-observation-revocation; fi\n'
        'exec "$1"\n'
    )
    return ["/bin/sh", "-ec", command, "harness", str(executable), str(permit_dir), model,
            str(boot_ms() + seconds * 1000), "yes" if for_other_pid else "no", str(library),
            "yes" if twice else "no"]


def check_log(path, expected):
    lines = path.read_bytes().splitlines()
    if expected == 0:
        assert lines == [], lines
        return
    boot_time = boot_ms()
    paths = set()
    for line in lines:
        boot, label = line.split(b" ")
        assert boot.startswith(b"boot_ms=") and 0 < int(boot.split(b"=")[1]) <= boot_time
        assert label.startswith(b"path=")
        paths.add(label.split(b"=")[1])
    assert len(lines) == expected and paths == PATHS, lines


def check():
    with tempfile.TemporaryDirectory() as scratch, tempfile.TemporaryDirectory(dir="/dev/shm") as control:
        work = pathlib.Path(scratch)
        permit_dir = pathlib.Path(control)
        executable, firmware, library = compile_observer(work, permit_dir)
        permit = permit_dir / "permit"
        log = permit_dir / "events"
        scoped_library = permit_dir / library.name
        scoped_library.symlink_to(library)
        for preload, expected in ((scoped_library, ""), (library, str(library))):
            result = subprocess.run([str(executable), "--check-observation-environment"],
                                    env={**os.environ, "LD_PRELOAD": str(preload),
                                         "AIRM_LAB_EXPECT_PRELOAD": expected},
                                    stdout=subprocess.PIPE, timeout=6)
            assert result.returncode == 0 and result.stdout == DELEGATED

        for kwargs, expected in [({}, 5), ({"model": "CGS1"}, 0), ({"seconds": -1}, 0),
                                  ({"seconds": 90}, 0), ({"for_other_pid": True}, 0)]:
            log.write_bytes(b"")
            log.chmod(0o600)
            result = subprocess.run(launch(executable, library, permit_dir, **kwargs), stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE, timeout=6, check=True)
            assert result.stdout == DELEGATED and not result.stderr
            check_log(log, expected)

        log.write_bytes(b"")
        for unrecognized in (b"CLEARGRASS_VERSION=4.5.7_0175\n",
                             b'CLEARGRASS_VERSION="4.5.6_0175"\nCLEARGRASS_VERSION=4.5.6_0175\n'):
            firmware.write_bytes(unrecognized)
            subprocess.run(launch(executable, library, permit_dir), stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE, timeout=6, check=True)
            check_log(log, 0)
        firmware.write_bytes(b"CLEARGRASS_VERSION=4.5.6_0175\n")

        original = executable.read_bytes()
        executable.write_bytes(original + b"synthetic-change")
        subprocess.run(launch(executable, library, permit_dir), stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, timeout=6, check=True)
        check_log(log, 0)
        executable.write_bytes(original)

        outside = work / "outside-event-log"
        outside.write_bytes(b"keep\n")
        log.unlink()
        log.symlink_to(outside)
        subprocess.run(launch(executable, library, permit_dir), stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, timeout=6, check=True)
        assert outside.read_bytes() == b"keep\n"
        log.unlink()
        log.touch(mode=0o600)

        for stop in ("permit removed", "expired", "log permissions changed"):
            log.write_bytes(b"")
            log.chmod(0o600)
            options = launch(executable, library, permit_dir, seconds=3, twice=True)
            process = subprocess.Popen(options, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                assert select.select([process.stdout], [], [], 4)[0]
                assert process.stdout.readline() == DELEGATED
                check_log(log, 5)
                if stop == "permit removed":
                    permit.unlink()
                elif stop == "expired":
                    deadline = int(permit.read_bytes().splitlines()[3].split()[1])
                    time.sleep(max(deadline - boot_ms() + 10, 0) / 1000)
                else:
                    log.chmod(0o644)
                stdout, stderr = process.communicate(b"\n", timeout=4)
                assert process.returncode == 0 and stdout == DELEGATED and not stderr
                check_log(log, 5)
            finally:
                if process.poll() is None:
                    process.kill()
                    process.communicate(timeout=4)

        log.write_bytes(b"")
        log.chmod(0o600)
        repeated = subprocess.run(launch(executable, library, permit_dir, twice=True), input=b"\n" * 14,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=6, check=True)
        assert repeated.stdout == DELEGATED * 15 and not repeated.stderr
        check_log(log, 64)
        print("Device observation: identity, log isolation, expiry, revocation and event limit passed")


if __name__ == "__main__":
    if sys.platform != "linux" or os.geteuid() != 0 or not pathlib.Path("/.dockerenv").exists():
        raise SystemExit("Run the observer test in the isolated Linux lab container.")
    check_repeatable_build()
    check()
