#!/usr/bin/env python3
"""Compare the loader bindings for both independent Qt lab libraries."""

import re
import subprocess
from pathlib import Path

LOADER = "/lib/ld-linux-aarch64.so.1"
QT_LIB_DIR = "/opt/qt-5.14.2/lib"
GET_SYMBOL = "_ZN21QNetworkAccessManager3getERK15QNetworkRequest"
CREATE_SYMBOL = "_ZN21QNetworkAccessManager13createRequestENS_9OperationERK15QNetworkRequestP9QIODevice"


def check_binding(client, source, symbol, expected, preload=""):
    env = {
        "LC_ALL": "C",
        "LD_LIBRARY_PATH": QT_LIB_DIR,
        "LD_PRELOAD": preload,
        "LD_TRACE_LOADED_OBJECTS": "1",
        "LD_WARN": "1",
        "LD_BIND_NOW": "1",
        "LD_DEBUG": "bindings",
    }
    result = subprocess.run(
        [LOADER, str(client)], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        universal_newlines=True, timeout=10, check=True,
    )
    trace = result.stdout + result.stderr
    if re.search(r"calling init:|initialize program:|transferring control:|"
                 r"observed Qt GET|not found|undefined symbol:", trace):
        raise ValueError("Unexpected initialization or dependency error in loader trace")

    binding = re.compile(
        rf"binding file {re.escape(str(source))} \[0\] to (.+?) \[0\]: "
        rf"normal symbol `{re.escape(symbol)}' \[Qt_5\]"
    )
    targets = set(binding.findall(trace))
    if targets != {str(expected)}:
        raise ValueError("Expected Qt_5 target {!s} for {!s}, got {!r}".format(expected, symbol, targets))


if __name__ == "__main__":
    client = Path("airm-lab").resolve()
    observer = Path("libairm-observe.so").resolve()
    router = Path("libairm-fixture-route.so").resolve()
    network = Path(QT_LIB_DIR) / "libQt5Network.so.5"
    check_binding(client, client, GET_SYMBOL, network)
    print("Loader trace without observer: Qt_5 GET resolves to Qt Network")
    check_binding(client, client, GET_SYMBOL, observer, str(observer))
    print("Loader trace with observer: Qt_5 GET resolves to the lab observer")
    check_binding(client, network, CREATE_SYMBOL, network)
    check_binding(client, network, CREATE_SYMBOL, router, str(router))
    print("Loader trace with fixture routing: Qt_5 createRequest resolves to the lab router")
