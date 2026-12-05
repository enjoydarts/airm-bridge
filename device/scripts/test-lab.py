#!/usr/bin/env python3
"""Run the Qt laboratory against disposable loopback HTTPS servers."""

import contextlib
import datetime
import http.server
import os
import pathlib
import socket
import ssl
import subprocess
import sys
import tempfile
import threading

BODY = b"fixture-ok\n"
TOKEN = "Bearer " + "a" * 64
OBSERVED_PATHS = (
    "/daily/locate", "/daily/searchCity", "/daily/weatherNow",
    "/daily/hourlyForecasts", "/daily/dailyForecasts",
)


def openssl(*args):
    result = subprocess.run(
        ["openssl"] + list(args), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        universal_newlines=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr)


def certificates(directory):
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
    for name, alt in [("valid", "IP:127.0.0.1"), ("wrong-host", "DNS:wrong.example.test"),
                      ("expired", "IP:127.0.0.1"), ("self-signed", "IP:127.0.0.1")]:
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
def server(directory, cert, redirect, body=BODY, allow_early_close=False, stalled=False, port=0):
    with http.server.HTTPServer(("127.0.0.1", port), Handler) as instance:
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
    else:
        main()
