#!/usr/bin/env python3
"""Run the Qt laboratory against disposable loopback HTTPS servers."""

import contextlib
import datetime
import hashlib
import http.server
import json
import os
import pathlib
import shlex
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time

BODY = b"fixture-ok\n"
TOKEN = "Bearer " + "a" * 64
OBSERVED_PATHS = (
    "/daily/locate", "/daily/searchCity", "/daily/weatherNow",
    "/daily/hourlyForecasts", "/daily/dailyForecasts",
)
SOURCE_HOST = "qing.cleargrass.com"
FIXTURE_HOST = "airm-bridge-fixtures-staging.fixture.workers.dev"


def openssl(*args):
    result = subprocess.run(
        ["openssl"] + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        universal_newlines=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr)


def certificates(directory, device_display=False):
    ca = directory / "ca.pem"
    key = directory / "ca.key"
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "7",
            "-subj", "/CN=AirM-Bridge ephemeral lab CA", "-keyout", str(key), "-out", str(ca))
    index = directory / "index"
    index.write_text("")
    serial = directory / "serial"
    serial.write_text("01\n")
    config = directory / "openssl.cnf"
    config.write_text(
        "[ca]\ndefault_ca=local\n[local]\n"
        "database={}\nserial={}\nnew_certs_dir={}\n"
        "default_md=sha256\npolicy=names\nunique_subject=no\n"
        "[names]\ncommonName=supplied\n".format(index, serial, directory)
    )
    cases = [("valid", "IP:127.0.0.1"), ("wrong-host", "DNS:wrong.example.test"),
             ("expired", "IP:127.0.0.1"), ("self-signed", "IP:127.0.0.1")]
    if device_display:
        cases.append(("device-display", "DNS:{},DNS:{}".format(SOURCE_HOST, FIXTURE_HOST)))
    for name, alt in cases:
        private = str(directory / (name + ".key"))
        csr = str(directory / (name + ".csr"))
        cert = str(directory / (name + ".pem"))
        ext = directory / "extensions"
        ext.write_text("subjectAltName=" + alt + "\nextendedKeyUsage=serverAuth\n")
        openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=AirM-Bridge lab",
                "-keyout", private, "-out", csr)
        if name == "self-signed":
            openssl("x509", "-req", "-in", csr, "-signkey", private, "-days", "1",
                    "-extfile", str(ext), "-out", cert)
        elif name == "expired":
            now = datetime.datetime.utcnow()
            start = (now - datetime.timedelta(days=2)).strftime("%Y%m%d%H%M%SZ")
            end = (now - datetime.timedelta(days=1)).strftime("%Y%m%d%H%M%SZ")
            openssl("ca", "-batch", "-config", str(config), "-cert", str(ca), "-keyfile", str(key),
                    "-in", csr, "-startdate", start, "-enddate", end, "-extfile", str(ext), "-out", cert)
        else:
            openssl("x509", "-req", "-in", csr, "-CA", str(ca), "-CAkey", str(key),
                    "-CAcreateserial", "-days", "1", "-extfile", str(ext), "-out", cert)


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.server.paths.append(self.path)
        source_headers = {
            "app-sign": "mock-source-sign", "Cookie": "mock=source", "X-Device-Id": "mock-source-device",
        }
        headers = self.headers
        if self.path == "/outside-allowlist":
            valid = (headers.get("Authorization") == "Bearer mock-source-authorization"
                     and all(headers.get(header) == value for header, value in source_headers.items()))
        else:
            valid = (self.path == "/daily/locate" and headers.get("Authorization") == TOKEN
                     and all(headers.get(header) is None for header in source_headers))
        if not valid:
            self.send_error(400)
            return
        if self.server.stalled:
            self.server.release_stalled.wait(7)
            return
        if self.server.redirect:
            self.send_response(302)
            self.send_header("Location", "/redirect-target")
            self.end_headers()
            return
        body = self.server.body if self.path != "/outside-allowlist" else BODY
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Set-Cookie", "synthetic=fixture")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        try:
            self.wfile.write(body)
        except OSError:
            if not self.server.allow_early_close:
                raise

    def log_message(self, *_args):
        pass


@contextlib.contextmanager
def server(directory, cert, redirect, body=BODY, allow_early_close=False, stalled=False, port=0, handler=Handler):
    with http.server.HTTPServer(("127.0.0.1", port), handler) as instance:
        instance.paths = []
        instance.redirect = redirect
        instance.body = body
        instance.allow_early_close = allow_early_close
        instance.stalled = stalled
        instance.release_stalled = threading.Event()
        context = ssl.SSLContext(ssl.PROTOCOL_TLSv1_2)
        context.load_cert_chain(str(directory / (cert + ".pem")), str(directory / (cert + ".key")))
        instance.socket = context.wrap_socket(instance.socket, server_side=True)
        thread = threading.Thread(target=instance.serve_forever)
        thread.start()
        try:
            yield instance
        finally:
            instance.release_stalled.set()
            instance.shutdown()
            thread.join()


def check(directory, cert, expected, preload):
    with server(directory, cert, expected == "redirect") as instance:
        env = dict(os.environ)
        if preload:
            env["LD_PRELOAD"] = str(pathlib.Path("libairm-observe.so").resolve())
        else:
            env.pop("LD_PRELOAD", None)
        result = subprocess.run(
            ["./airm-lab", "https://127.0.0.1:{}".format(instance.server_port),
             str(directory / "ca.pem"), expected],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            universal_newlines=True, timeout=10, check=False,
        )
        if result.returncode or result.stderr:
            raise RuntimeError("{} {} preload={}: {}".format(cert, expected, preload, result.stderr))
        if expected.startswith("tls-"):
            paths = []
        else:
            paths = ["/outside-allowlist" if expected == "passthrough" else "/daily/locate"]
        if instance.paths != paths:
            raise RuntimeError("Unexpected loopback requests {}".format(instance.paths))
        print("{} {} preload={}: pass".format(cert, expected, preload))


def check_observation(preload, opted_in=True):
    env = dict(os.environ)
    env.pop("LD_PRELOAD", None)
    if preload:
        env["LD_PRELOAD"] = str(pathlib.Path("libairm-observe.so").resolve())
    command = ["./airm-lab", "--observe-paths"] if opted_in else ["./airm-unmarked"]
    result = subprocess.run(
        command, env=env, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, universal_newlines=True, timeout=10, check=True,
    )
    expected = ["airm-bridge: observed Qt GET " + path for path in OBSERVED_PATHS] if preload and opted_in else []
    if result.stdout != "15 requests delegated unchanged\n" or result.stderr.splitlines() != expected:
        raise RuntimeError("Unexpected request delegation or observation output for preload={}".format(preload))
    print("Exact weather path observation preload={} opted-in={}: pass".format(preload, opted_in))


def check_isolated_reply(directory, cert, scenario, body=b'{"code":0,"data":{}}'):
    with server(directory, cert, scenario == "redirect", body,
                allow_early_close=scenario == "oversized", stalled=scenario == "timeout") as instance:
        env = dict(os.environ)
        env["LD_PRELOAD"] = str(pathlib.Path("libairm-fixture-route.so").resolve())
        result = subprocess.run(
            ["./airm-lab", "https://127.0.0.1:{}".format(instance.server_port),
             str(directory / "ca.pem"), "isolated-" + scenario],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            universal_newlines=True, timeout=10, check=False,
        )
        if result.returncode or result.stderr:
            raise RuntimeError("Isolated {} exited {}: {}".format(scenario, result.returncode, result.stderr))
        if scenario.startswith("tls-") or scenario == "abort":
            paths = []
        else:
            paths = ["/outside-allowlist" if scenario == "passthrough" else "/daily/locate"]
        if instance.paths != paths:
            raise RuntimeError("Unexpected isolated loopback requests {}".format(instance.paths))
        print("Isolated fixture reply {}: pass".format(scenario))


def require_loopback(host):
    addresses = {entry[4][0] for entry in socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)}
    if addresses != {"127.0.0.1"}:
        raise RuntimeError("The synthetic staging host must resolve only to loopback")


def check_staging_tls_stall():
    host = "airm-bridge-device-staging.fixture.workers.dev"
    require_loopback(host)
    env = dict(os.environ)
    env.pop("LD_PRELOAD", None)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 443))
        listener.listen(1)
        result = subprocess.run(
            ["./airm-staging-tls", "https://" + host], env=env, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, universal_newlines=True, timeout=12, check=False,
        )
        listener.settimeout(1)
        listener.accept()[0].close()
    if (result.returncode != 1 or result.stderr
            or result.stdout != "result=error security=unverified category=timeout status=0\n"):
        raise RuntimeError("A stalled handshake must time out without being reported as verified")
    print("Stalled TLS handshake remains unverified")


def check_staging_fixture_arguments():
    origin = "https://airm-bridge-fixtures-staging.fixture.workers.dev"
    other = "https://airm-bridge-fixtures-staging.other.workers.dev"
    token = "b" * 64
    cases = [
        ("https://api.airm-bridge.com", origin + "\n" + token + "\n", "invalid_origin"),
        (origin + "/daily/locate", origin + "\n" + token + "\n", "invalid_origin"),
        (origin, other + "\n" + token + "\n", "invalid_fixture_credential"),
        (origin, origin + "\n" + token[:-1] + "\n", "invalid_fixture_credential"),
        (origin, origin + "\n" + token + "\nextra\n", "invalid_fixture_credential"),
        (origin, origin + "\n" + "b" * 400 + "\n", "invalid_fixture_credential"),
    ]
    for url, stdin, status in cases:
        result = subprocess.run(["./airm-staging-tls", "--fixture", url], input=stdin,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                universal_newlines=True, timeout=4, check=False)
        expected = "result=error security=not_attempted category={} status=0\n".format(status)
        if result.returncode != 1 or result.stderr or result.stdout != expected:
            raise RuntimeError("Unexpected result for isolated fixture probe argument case " + status)
    print("The protected fixture probe rejects invalid origins and unbound credentials before opening a connection")


def check_staging_fixture_bad_tls():
    host = "airm-bridge-fixtures-staging.fixture.workers.dev"
    require_loopback(host)
    origin = "https://" + host
    env = dict(os.environ)
    env.pop("LD_PRELOAD", None)
    with tempfile.TemporaryDirectory() as temporary:
        directory = pathlib.Path(temporary)
        certificates(directory)
        with server(directory, "self-signed", False, port=443) as instance:
            result = subprocess.run(["./airm-staging-tls", "--fixture", origin],
                                    input=origin + "\n" + "b" * 64 + "\n", env=env,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                    universal_newlines=True, timeout=10, check=False)
            expected = "result=error security=failed category=tls_failure status=0\n"
            if result.returncode != 1 or result.stderr or result.stdout != expected or instance.paths:
                raise RuntimeError("A certificate failure must precede the fixture HTTP request")
    print("An untrusted staging certificate stops the fixture request before HTTP authentication")


class DeviceDisplayHandler(Handler):
    def do_GET(self):
        headers = self.headers
        host = headers.get("Host")
        self.server.paths.append((host, self.path))
        source_headers = {
            "app-sign": "mock-source-sign", "Cookie": "mock=source", "X-Device-Id": "mock-source-device",
        }
        if host == FIXTURE_HOST:
            label = "fixture"
            valid = (self.path == "/daily/weatherNow?city_id=test_bridgeville"
                     and headers.get("Authorization") == TOKEN
                     and all(headers.get(header) is None for header in source_headers))
        else:
            label = "original"
            valid = (host == SOURCE_HOST
                     and self.path in {"/daily/weatherNow?city_id=mock-source-city", "/daily/locate"}
                     and headers.get("Authorization") == "Bearer mock-source-authorization"
                     and all(headers.get(header) == value for header, value in source_headers.items()))
        if not valid:
            self.send_error(400)
            return
        if self.server.stalled:
            self.server.request_received.set()
            if not self.server.release_stalled.wait(3):
                return
        data = {"source": label}
        if label == "fixture":
            data.update(city_id="test_bridgeville",
                        weather={"temperature": 10, "pub_time": 1893456000, "skycon": "CLOUDY"})
            if self.server.body == b"invalid":
                data["city_id"] = "different-fixture"
        body = json.dumps({"code": 0, "data": data}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def compile_device_display(directory, runtime):
    app = directory / "synthetic-application"
    shutil.copy2("airm-lab", str(app))
    digest = hashlib.sha256(app.read_bytes()).hexdigest()
    firmware = directory / "os-release"
    firmware.write_text("CLEARGRASS_VERSION=4.5.6_0175\n")
    library = directory / "libairm-device-fixture.so"
    compiler = shlex.split(os.environ.get("CXX", "c++"))
    qt = subprocess.check_output(["pkg-config", "--cflags", "--libs", "Qt5Network"],
                                 universal_newlines=True).split()
    subprocess.run(compiler + [
        "-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared", "-pthread",
        "-DAIRM_DEVICE_FIXTURE", '-DAIRM_DEVICE_STOCK_SHA256="' + digest + '"',
        '-DAIRM_OBSERVE_EXECUTABLE="' + str(app) + '"',
        '-DAIRM_OBSERVE_FIRMWARE="' + str(firmware) + '"',
        '-DAIRM_OBSERVE_DIRECTORY="' + str(runtime) + '"',
        "fixture-route.cpp", "observation-gate.cpp", "routing.cpp", "compatibility-path.cpp",
        "staging-fixture.cpp", "-Wl,-z,defs", "-Wl,--version-script=fixture-route.map",
        "-o", str(library),
    ] + qt + ["-ldl"], timeout=30, check=True)
    preload = runtime / library.name
    preload.symlink_to(library)
    return app, firmware, preload


def check_device_display():
    if os.geteuid() != 0 or not pathlib.Path("/.dockerenv").exists():
        raise RuntimeError("Run the display test in the isolated Linux lab container")
    for host in (SOURCE_HOST, FIXTURE_HOST):
        require_loopback(host)
    with tempfile.TemporaryDirectory() as temporary, tempfile.TemporaryDirectory(dir="/dev/shm") as session:
        directory, runtime = pathlib.Path(temporary), pathlib.Path(session)
        app, firmware, preload = compile_device_display(directory, runtime)
        fixture_expected = (FIXTURE_HOST, "/daily/weatherNow?city_id=test_bridgeville")
        original_expected = (SOURCE_HOST, "/daily/weatherNow?city_id=mock-source-city")
        permit = runtime / "permit"
        credential = runtime / "fixture"
        credential.write_text("https://" + FIXTURE_HOST + "\n" + "a" * 64 + "\n")
        credential.chmod(0o600)
        certificates(directory, device_display=True)

        def run(expected, *, mode="airm-bridge-fixture-display-v1", model="CGS2", seconds=20,
                permit_enabled=True, other_pid=False, route="weatherNow", revoke=None):
            if permit.exists():
                permit.unlink()
            now = int(time.clock_gettime(getattr(time, "CLOCK_BOOTTIME", 7)) * 1000)
            script = (
                'umask 077\n'
                'if [ "$6" = yes ]; then\n'
                '  if [ "$7" = yes ]; then pid=1; else pid=$$; fi\n'
                '  printf "%s\\nmodel %s\\npid %s\\nexpires_ms %s\\n" "$2" "$3" "$pid" "$4" > "$1/permit"\n'
                'fi\n'
                'export LD_PRELOAD="$5"\n'
                'shift 7\n'
                'exec "$@"\n'
            )
            command = ["/bin/sh", "-ec", script, "fixture", str(runtime), mode, model,
                       str(now + seconds * 1000), str(preload), "yes" if permit_enabled else "no",
                       "yes" if other_pid else "no", str(app), "--check-device-display-reply",
                       str(directory / "ca.pem"), expected, route]
            with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
                try:
                    if revoke is not None:
                        if not revoke.request_received.wait(4):
                            raise RuntimeError("No trial request to revoke")
                        permit.unlink()
                        revoke.release_stalled.set()
                    stdout, stderr = child.communicate(timeout=8)
                    if child.returncode or stdout or stderr:
                        raise RuntimeError("Unexpected device display result for {}: {}".format(expected, stderr))
                finally:
                    if child.poll() is None:
                        child.kill()
                        child.communicate(timeout=5)

        with server(directory, "device-display", False, port=443, handler=DeviceDisplayHandler) as instance:
            run("fixture")
            run("original", route="locate")
            for denied in ({"permit_enabled": False}, {"model": "CGS1"}, {"other_pid": True},
                           {"seconds": -1}, {"seconds": 31}, {"mode": "airm-bridge-observe-v1"}):
                run("original", **denied)
            firmware.write_text("CLEARGRASS_VERSION=4.5.7_0175\n")
            run("original")
            firmware.write_text("CLEARGRASS_VERSION=4.5.6_0175\n")
            original_app = app.read_bytes()
            app.write_bytes(original_app + b"synthetic modified digest")
            run("original")
            app.write_bytes(original_app)
            credential.chmod(0o644)
            run("original")
            credential.chmod(0o600)
            if instance.paths != [fixture_expected, (SOURCE_HOST, "/daily/locate")] + [original_expected] * 9:
                raise RuntimeError("Display authorization changed unrelated requests or leaked source data")

        with server(directory, "device-display", False, stalled=True,
                    port=443, handler=DeviceDisplayHandler) as instance:
            instance.request_received = threading.Event()
            run("revoked", revoke=instance)
            if instance.paths != [fixture_expected]:
                raise RuntimeError("Revocation must cancel the result without a second request")

        with server(directory, "self-signed", False, port=443, handler=DeviceDisplayHandler) as instance:
            run("untrusted")
            if instance.paths:
                raise RuntimeError("An invalid certificate must prevent HTTP authentication")

        with server(directory, "device-display", False, body=b"invalid",
                    port=443, handler=DeviceDisplayHandler) as instance:
            run("invalid")
            if instance.paths != [fixture_expected]:
                raise RuntimeError("An invalid display response must not cause a subsequent original request")
    print("Device display route: independent credentials, identity, permit, revocation and TLS passed")


def main():
    check_observation(False)
    check_observation(True)
    check_observation(True, opted_in=False)
    check_staging_fixture_arguments()
    with tempfile.TemporaryDirectory() as temporary:
        directory = pathlib.Path(temporary)
        certificates(directory)
        check(directory, "valid", "success", False)
        check(directory, "valid", "success", True)
        check(directory, "valid", "passthrough", False)
        check(directory, "valid", "passthrough", True)
        check(directory, "valid", "redirect", True)
        for invalid in ("wrong-host", "expired", "self-signed"):
            check(directory, invalid, "tls-" + invalid, True)
            check_isolated_reply(directory, invalid, "tls-" + invalid)
        for scenario in ("success", "caller-proxy", "passthrough", "redirect", "abort", "auto-delete", "timeout"):
            check_isolated_reply(directory, "valid", scenario)
        check_isolated_reply(directory, "valid", "oversized", b"x" * (1024 * 1024 + 1))
        check_isolated_reply(directory, "valid", "invalid-body", b"not JSON")
        check_isolated_reply(directory, "valid", "invalid-envelope", b'{"code":0,"data":[]}')


if __name__ == "__main__":
    if sys.argv[1:] == ["--staging-tls-stall"]:
        check_staging_tls_stall()
    elif sys.argv[1:] == ["--staging-fixture-bad-tls"]:
        check_staging_fixture_bad_tls()
    elif sys.argv[1:] == ["--device-display"]:
        check_device_display()
    else:
        main()
