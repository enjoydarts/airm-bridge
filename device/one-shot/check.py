from contextlib import closing, contextmanager
import fcntl
from hashlib import sha256
import os
from pathlib import Path
import select
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import unittest


ROOT = Path("/tmp/airm-one-shot-fixture")
TARGET = ROOT / "app"
WRAPPER = ROOT / "wrapper"
REFERENCE = ROOT / "original"
MARKER = ROOT / "activate"
ALIAS = ROOT / "alias"
INSTALLER = Path(__file__).resolve().parent.parent / "scripts/release/release.sh"
ARGS = ["original argv zero", "one two", "", "--flag"]
ENV = {"FIXTURE_VALUE": "one two", "FIXTURE_EMPTY": ""}
BASELINE = (
    "exe=/tmp/airm-one-shot-fixture/app\n"
    "comm=app\n"
    "argv=original argv zero\n"
    "argv=one two\n"
    "argv=\n"
    "argv=--flag\n"
    "env=FIXTURE_VALUE=one two\n"
    "env=FIXTURE_EMPTY=\n"
)
ACTIVE = BASELINE + "env=AIRM_SYNTHETIC_ONESHOT=1\n"
RELEASE_ACTIVE = BASELINE + "env=AIRM_SYNTHETIC_ONESHOT=release\n"


def mountinfo():
    return [line.split() for line in Path("/proc/self/mountinfo").read_text().splitlines()]


def target_mount_count():
    return sum(record[4] == str(TARGET) for record in mountinfo())


def require_isolation():
    if not (sys.platform == "linux" and os.uname().machine == "aarch64"
            and os.geteuid() == 0 and Path("/.dockerenv").exists()):
        raise SystemExit("Run this harness in the documented Linux ARM64 Docker container.")

    records = mountinfo()
    root = [record for record in records if record[4] == "/"]
    temp = [record for record in records if record[4] == "/tmp"]
    interfaces = [flags.parent.name for flags in Path("/sys/class/net").glob("*/flags")
                  if int(flags.read_text(), 16) & 1]
    if not (len(root) == 1 and "ro" in root[0][5].split(",")
            and len(temp) == 1 and temp[0][6:8] == ["-", "tmpfs"]
            and interfaces == ["lo"]):
        raise SystemExit("Use a read-only container with a private /tmp tmpfs and no network.")


@contextmanager
def overlay(source=WRAPPER, target=TARGET):
    previous = sum(record[4] == str(target) for record in mountinfo())
    subprocess.run(["mount", "--bind", str(source), str(target)], check=True, timeout=5)
    try:
        yield
    finally:
        if sum(record[4] == str(target) for record in mountinfo()) > previous:
            subprocess.run(["umount", str(target)], check=True, timeout=5)


def invoke(path=TARGET, environment=ENV, pass_fds=(), stdout=subprocess.PIPE):
    return subprocess.run(
        ARGS, executable=str(path), env=environment, universal_newlines=True,
        pass_fds=pass_fds, stdout=stdout, stderr=subprocess.PIPE, timeout=5,
    )


def arm(contents=None, seconds=10, release=False):
    if contents is None:
        # CLOCK_BOOTTIME is 7 on Linux. Python 3.6 omits the named constant.
        now = time.clock_gettime(getattr(time, "CLOCK_BOOTTIME", 7))
        contents = "expires_ms={}\n".format(int((now + seconds) * 1000))
        if release:
            contents += "release=fixture\n"
    with os.fdopen(os.open(str(MARKER), os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), "w") as marker:
        marker.write(contents)


def ready(process):
    if select.select([process.stdout], [], [], 5)[0]:
        return process.stdout.readline()
    return ""


class OneShotIntegration(unittest.TestCase):
    def setUp(self):
        ROOT.mkdir(mode=0o700)
        self.addCleanup(shutil.rmtree, str(ROOT))
        shutil.copy2("fixture-app", str(REFERENCE))
        shutil.copy2("one-shot-fixture", str(WRAPPER))
        os.link(str(REFERENCE), str(TARGET))

    def assertLaunch(self, expected=BASELINE, environment=ENV, pass_fds=()):
        launched = invoke(environment=environment, pass_fds=pass_fds)
        self.assertEqual(launched.returncode, 0, launched.stderr)
        self.assertEqual(launched.stderr, "")
        self.assertEqual(launched.stdout, expected)

    def assertRefused(self, path=TARGET):
        launched = invoke(path)
        self.assertNotEqual(launched.returncode, 0)
        self.assertEqual(launched.stdout, "")

    def test_normal_launch(self):
        self.assertLaunch()

    def install_fixture_release(self, with_previous=False):
        fake_root = ROOT / "release-root"
        for directory in ("oem/bin", "oem/etc", "userdata"):
            (fake_root / directory).mkdir(parents=True)
        stock = fake_root / "oem/bin/QingSnow2App"
        shutil.copy2(str(REFERENCE), str(stock))
        (fake_root / "oem/etc/os-release").write_text("CLEARGRASS_VERSION=4.5.6_0175\n")
        bundle = Path("fixture-bundle").resolve()
        manifest = (bundle / "manifest").read_bytes()
        artifact = (bundle / "libairm-observe.so").read_bytes()
        manifest_format = (
            "airm-bridge-release-v1\nmodel CGS2\nfirmware 4.5.6_0175\n"
            "stock-sha256 {}\nartifact {} libairm-observe.so\n"
        )
        stock_digest = sha256(stock.read_bytes()).hexdigest()
        expected_manifest = manifest_format.format(stock_digest, sha256(artifact).hexdigest()).encode("ascii")
        self.assertEqual(manifest, expected_manifest)
        pin = sha256(expected_manifest).hexdigest()

        def install(source, manifest_pin):
            subprocess.run(
                ["sh", str(INSTALLER), "install", str(fake_root), "CGS2", "4.5.6_0175",
                 str(source), manifest_pin], check=True, timeout=10,
            )

        previous = ""
        if with_previous:
            prior_bundle = ROOT / "previous-bundle"
            prior_bundle.mkdir()
            prior_artifact = artifact + b"alternate fixture"
            prior_manifest = manifest_format.format(stock_digest, sha256(prior_artifact).hexdigest())
            (prior_bundle / "manifest").write_text(prior_manifest)
            (prior_bundle / "libairm-observe.so").write_bytes(prior_artifact)
            previous = sha256(prior_manifest.encode("ascii")).hexdigest()
            install(prior_bundle, previous)

        install(bundle, pin)
        managed = fake_root / "userdata/custom/airm-bridge"
        self.assertEqual((managed / "state").read_text(),
                         "enabled=false\ncurrent={}\nprevious={}\n".format(pin, previous))
        installed = managed / "releases" / pin / "lib/libairm-observe.so"
        self.assertEqual(installed.read_bytes(), artifact)
        return installed

    def test_guarded_release_loads_installed_library_once(self):
        self.install_fixture_release()
        arm(seconds=3, release=True)
        with subprocess.Popen([str(WRAPPER), "--guard"], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              universal_newlines=True) as guard:
            try:
                self.assertEqual(ready(guard), "ready\n")
                self.assertLaunch(RELEASE_ACTIVE + "release=installed fixture\n")
                self.assertEqual(target_mount_count(), 0)
                self.assertFalse(MARKER.exists())
                self.assertLaunch()
            finally:
                _, errors = guard.communicate(timeout=5)
            self.assertEqual(guard.returncode, 0, errors)

    def test_installed_release_requires_activation(self):
        self.install_fixture_release()
        with overlay():
            self.assertLaunch()
        self.assertEqual(target_mount_count(), 0)

    def test_retained_release_after_rollback_uses_normal_startup(self):
        installed = self.install_fixture_release(with_previous=True)
        subprocess.run(
            ["sh", str(INSTALLER), "rollback", str(ROOT / "release-root"), "CGS2", "4.5.6_0175"],
            check=True, timeout=10,
        )
        self.assertTrue(installed.is_file())
        self.assertTrue((installed.parents[3] / "state").read_text().endswith(
            "\nprevious={}\n".format(installed.parents[1].name)))
        arm(release=True)
        with overlay():
            self.assertLaunch()
        self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())

    def test_release_activation_requires_installed_artifact(self):
        arm(release=True)
        with overlay():
            self.assertLaunch()
        self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())

    def test_release_activation_preserves_occupied_handoff_descriptor(self):
        self.install_fixture_release()
        with REFERENCE.open("rb") as source:
            occupied = fcntl.fcntl(source, fcntl.F_DUPFD, 64)
            try:
                self.assertEqual(occupied, 64)
                arm(release=True)
                with overlay():
                    self.assertLaunch(pass_fds=(occupied,))
            finally:
                os.close(occupied)
        self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())

    def test_tampered_release_uses_normal_startup(self):
        installed = self.install_fixture_release()
        with installed.open("r+b") as artifact:
            artifact.seek(-1, os.SEEK_END)
            byte = artifact.read(1)
            artifact.seek(-1, os.SEEK_END)
            artifact.write(bytes([byte[0] ^ 1]))
        arm(release=True)
        with overlay():
            self.assertLaunch()
        self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())

    def test_preopened_cache_file_and_directory_reach_original_after_private_mount(self):
        cache = ROOT / "weather-cache"
        cache.mkdir()
        (cache / "current").write_text("stock")
        staged = ROOT / "staged-cache"
        staged.mkdir()
        (staged / "current").write_text("trial")
        file_fd = os.open(str(cache / "current"), os.O_WRONLY)
        self.addCleanup(os.close, file_fd)
        directory_fd = os.open(str(cache), os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, directory_fd)
        child_code = (
            "import os, subprocess, sys\n"
            "from pathlib import Path\n"
            "cache, staged, file_fd, directory_fd = sys.argv[1:]\n"
            "subprocess.run(['mount', '--bind', staged, cache], check=True, timeout=5)\n"
            "assert (Path(cache) / 'current').read_text() == 'trial'\n"
            "assert os.write(int(file_fd), b'write') == 5\n"
            "with os.fdopen(os.open('entry', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600,\n"
            "                       dir_fd=int(directory_fd)), 'w') as entry:\n"
            "    entry.write('original directory')\n"
            "assert not (Path(cache) / 'entry').exists()\n"
        )
        subprocess.run(["unshare", "--mount", "--propagation", "private", sys.executable,
                        "-c", child_code, str(cache), str(staged), str(file_fd), str(directory_fd)],
                       pass_fds=(file_fd, directory_fd), timeout=5, check=True)
        self.assertEqual((cache / "current").read_text(), "write")
        self.assertEqual((cache / "entry").read_text(), "original directory")
        self.assertEqual((staged / "current").read_text(), "trial")

    def test_fixture_cache_writes_stay_in_child_mount_namespace(self):
        userdata = ROOT / "userdata"
        userdata.mkdir()
        alias = ROOT / "data"
        alias.symlink_to(userdata)
        cache = userdata / "weather-cache"
        cache.mkdir()
        (cache / "current").write_text("normal weather\n")
        (cache / "settings").write_text("normal settings\n")
        staged = ROOT / "fixture-cache"
        shutil.copytree(str(cache), str(staged))
        database = userdata / "Snow2.db"
        with closing(sqlite3.connect(str(database))) as parent_database:
            self.assertEqual(parent_database.execute("PRAGMA journal_mode=WAL").fetchone(), ("wal",))
            parent_database.execute("CREATE TABLE measurements (value INTEGER NOT NULL)")
            parent_database.execute("INSERT INTO measurements VALUES (400)")
            parent_database.commit()

        child_source = (
            "from pathlib import Path\n"
            "import sqlite3\n"
            "import subprocess\n"
            "import sys\n"
            "cache, staged, database = (Path(arg) for arg in sys.argv[1:])\n"
            "subprocess.run(['mount', '--bind', str(staged), str(cache)], check=True, timeout=5)\n"
            "assert (cache / 'current').read_text() == 'normal weather\\n'\n"
            "(cache / 'current').write_text('fixture weather\\n')\n"
            "(cache / 'supplemental').write_text('fixture only\\n')\n"
            "(cache / 'settings').unlink()\n"
            "sensor = sqlite3.connect(str(database))\n"
            "sensor.execute('INSERT INTO measurements VALUES (410)')\n"
            "sensor.commit()\n"
            "print('written', flush=True)\n"
            "assert input() == 'checked'\n"
            "assert sensor.execute('SELECT value FROM measurements ORDER BY rowid').fetchall() == [(400,), (410,), (420,)]\n"
            "sensor.close()\n"
        )
        command = ["unshare", "--mount", "--propagation", "private", sys.executable,
                   "-c", child_source, str(alias / cache.name), str(staged), str(alias / database.name)]

        def check_original_cache():
            self.assertEqual((cache / "current").read_text(), "normal weather\n")
            self.assertEqual((cache / "settings").read_text(), "normal settings\n")
            self.assertFalse((cache / "supplemental").exists())
            self.assertFalse(any(record[4] == str(cache) for record in mountinfo()))

        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, universal_newlines=True) as child:
            try:
                self.assertEqual(ready(child), "written\n")
                check_original_cache()
                self.assertEqual((staged / "current").read_text(), "fixture weather\n")
                self.assertEqual((staged / "supplemental").read_text(), "fixture only\n")
                self.assertFalse((staged / "settings").exists())
                with closing(sqlite3.connect(str(database))) as parent_database:
                    self.assertEqual(parent_database.execute(
                        "SELECT value FROM measurements ORDER BY rowid").fetchall(), [(400,), (410,)])
                    parent_database.execute("INSERT INTO measurements VALUES (420)")
                    parent_database.commit()
                _, errors = child.communicate(input="checked\n", timeout=5)
                self.assertEqual(child.returncode, 0, errors)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.communicate(timeout=5)
        check_original_cache()
        with closing(sqlite3.connect(str(database))) as parent_database:
            self.assertEqual(parent_database.execute(
                "SELECT value FROM measurements ORDER BY rowid").fetchall(), [(400,), (410,), (420,)])

    def test_absent_marker_detaches_and_preserves_startup(self):
        with overlay():
            self.assertLaunch()
            self.assertEqual(target_mount_count(), 0)
        self.assertLaunch()

    def test_valid_marker_is_used_once(self):
        arm()
        with overlay():
            self.assertLaunch(ACTIVE)
            self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())
        self.assertLaunch()
        with overlay():
            self.assertLaunch()

    def test_inherited_writable_file_or_directory_disables_activation(self):
        cache = ROOT / "cache"
        cache.write_text("original")
        for source, flags in ((cache, os.O_WRONLY), (cache, os.O_RDWR),
                              (ROOT, os.O_RDONLY | os.O_DIRECTORY), (ROOT, os.O_PATH)):
            with self.subTest(source=source.name, flags=flags):
                fd = os.open(str(source), flags)
                try:
                    arm()
                    with overlay():
                        self.assertLaunch(pass_fds=(fd,))
                        self.assertEqual(target_mount_count(), 0)
                    self.assertFalse(MARKER.exists())
                finally:
                    os.close(fd)
        self.assertEqual(cache.read_text(), "original")

    def test_inherited_socket_disables_activation(self):
        for socket_type in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
            with self.subTest(socket_type=socket_type):
                reader, inherited = socket.socketpair(socket.AF_UNIX, socket_type)
                with reader, inherited:
                    arm()
                    with overlay():
                        self.assertLaunch(pass_fds=(inherited.fileno(),))
                        self.assertEqual(target_mount_count(), 0)
                    self.assertFalse(MARKER.exists())

    def test_socket_stdout_uses_normal_launch_and_keeps_output(self):
        reader, redirected = socket.socketpair()
        with reader, redirected:
            reader.settimeout(5)
            arm()
            with overlay():
                launched = invoke(stdout=redirected)
                self.assertEqual(launched.returncode, 0, launched.stderr)
                self.assertEqual(launched.stderr, "")
                self.assertEqual(target_mount_count(), 0)
            redirected.shutdown(socket.SHUT_WR)
            with reader.makefile("r") as output:
                self.assertEqual(output.read(), BASELINE)
        self.assertFalse(MARKER.exists())

    def test_inherited_read_only_regular_file_allows_activation(self):
        with REFERENCE.open("rb") as source:
            arm()
            with overlay():
                self.assertLaunch(ACTIVE, pass_fds=(source.fileno(),))
            self.assertFalse(MARKER.exists())

    def test_writable_stdout_uses_normal_launch_and_keeps_output(self):
        output = ROOT / "output"
        with output.open("w") as redirected:
            arm()
            with overlay():
                launched = invoke(stdout=redirected)
                self.assertEqual(launched.returncode, 0, launched.stderr)
                self.assertEqual(launched.stderr, "")
                self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())
        self.assertEqual(output.read_text(), BASELINE)

    def test_invalid_marker_uses_original_environment(self):
        arm("different\n")
        with overlay():
            self.assertLaunch()
            self.assertEqual(target_mount_count(), 0)

    def test_expired_and_excessive_leases_use_original_environment(self):
        for seconds in (-1, 90):
            with self.subTest(seconds=seconds):
                arm(seconds=seconds)
                with overlay():
                    self.assertLaunch()
                    self.assertEqual(target_mount_count(), 0)
                self.assertFalse(MARKER.exists())

    def test_guard_expires_even_after_controller_is_killed(self):
        controller_source = (
            "import subprocess, sys, time\n"
            "guard = subprocess.Popen([sys.argv[1], '--guard'], start_new_session=True,\n"
            "                         stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,\n"
            "                         stderr=subprocess.DEVNULL, universal_newlines=True)\n"
            "print(guard.stdout.readline().strip(), flush=True)\n"
            "time.sleep(30)\n"
        )
        arm(seconds=3)
        with subprocess.Popen([sys.executable, "-c", controller_source, str(WRAPPER)],
                              stdout=subprocess.PIPE, universal_newlines=True) as controller:
            try:
                self.assertEqual(ready(controller), "ready\n")
                self.assertEqual(target_mount_count(), 1)
            finally:
                controller.kill()
                controller.wait(timeout=5)

        deadline = time.monotonic() + 5
        while target_mount_count() and time.monotonic() < deadline:
            time.sleep(0.025)
        self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())
        self.assertLaunch()

    def test_guard_allows_one_launch_and_keeps_other_mounts(self):
        ALIAS.touch()
        arm(seconds=3)
        with overlay(REFERENCE, ALIAS):
            with subprocess.Popen([str(WRAPPER), "--guard"], stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                  universal_newlines=True) as guard:
                try:
                    self.assertEqual(ready(guard), "ready\n")
                    self.assertLaunch(ACTIVE)
                    self.assertEqual(target_mount_count(), 0)
                    self.assertFalse(MARKER.exists())
                    self.assertLaunch()
                finally:
                    _, errors = guard.communicate(timeout=5)
                self.assertEqual(guard.returncode, 0, errors)
                self.assertTrue(any(record[4] == str(ALIAS) for record in mountinfo()))

    def test_guard_refuses_a_mount_it_did_not_install(self):
        arm()
        with overlay(REFERENCE):
            guard = subprocess.run([str(WRAPPER), "--guard"], stdin=subprocess.DEVNULL,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=5)
            self.assertNotEqual(guard.returncode, 0)
            self.assertEqual(guard.stdout, b"")
            self.assertEqual(target_mount_count(), 1)
            self.assertTrue(MARKER.exists())

    def test_guard_keeps_a_replacement_mount_of_the_same_file(self):
        arm(seconds=3)
        with subprocess.Popen([str(WRAPPER), "--guard"], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              universal_newlines=True) as guard:
            self.assertEqual(ready(guard), "ready\n")
            subprocess.run(["umount", "--lazy", str(TARGET)], check=True, timeout=5)
            with overlay():
                _, errors = guard.communicate(timeout=5)
                self.assertNotEqual(guard.returncode, 0, errors)
                self.assertEqual(target_mount_count(), 1)
                self.assertFalse(MARKER.exists())
        self.assertLaunch()

    def test_guard_rolls_back_when_the_readiness_pipe_is_closed(self):
        read_end, write_end = os.pipe()
        os.close(read_end)
        arm(seconds=20)
        try:
            guard = subprocess.run([str(WRAPPER), "--guard"], stdin=subprocess.DEVNULL,
                                   stdout=write_end, stderr=subprocess.PIPE, timeout=5)
            self.assertEqual(guard.returncode, 0, guard.stderr)
        finally:
            os.close(write_end)
        self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())
        self.assertLaunch()

    def test_symlink_marker_is_ignored(self):
        ALIAS.write_text("activate\n")
        ALIAS.chmod(0o600)
        MARKER.symlink_to(ALIAS)
        with overlay():
            self.assertLaunch()
            self.assertEqual(target_mount_count(), 0)
        self.assertTrue(MARKER.is_symlink())
        self.assertEqual(ALIAS.read_text(), "activate\n")

    def test_inherited_indicator_is_left_unchanged(self):
        arm()
        environment = dict(ENV, AIRM_SYNTHETIC_ONESHOT="inherited")
        with overlay():
            self.assertLaunch(BASELINE + "env=AIRM_SYNTHETIC_ONESHOT=inherited\n", environment)
            self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())

    def test_unrecognized_candidate_runs_without_indicator(self):
        TARGET.unlink()
        shutil.copy2("fixture-app", str(TARGET))
        arm()
        with overlay():
            self.assertLaunch()
            self.assertEqual(target_mount_count(), 0)
        self.assertFalse(MARKER.exists())

    def test_alternate_launch_path_preserves_overlay_and_marker(self):
        ALIAS.symlink_to(TARGET)
        arm()
        with overlay():
            self.assertRefused(WRAPPER)
            self.assertRefused(ALIAS)
            self.assertEqual(target_mount_count(), 1)
            self.assertTrue(MARKER.exists())
            self.assertLaunch(ACTIVE)

    def test_unmounted_wrapper_cannot_relaunch_itself(self):
        TARGET.unlink()
        os.link(str(WRAPPER), str(TARGET))
        arm()
        self.assertRefused()
        self.assertTrue(MARKER.exists())

    def test_stacked_mounts_are_left_in_place(self):
        arm()
        with overlay(REFERENCE), overlay():
            self.assertRefused()
            self.assertEqual(target_mount_count(), 2)
            self.assertTrue(MARKER.exists())
        self.assertLaunch()

    def test_shared_overlay_is_left_in_place(self):
        arm()
        with overlay():
            subprocess.run(["mount", "--make-shared", str(TARGET)], check=True, timeout=5)
            self.assertRefused()
            self.assertEqual(target_mount_count(), 1)
            self.assertTrue(MARKER.exists())

    def test_unrelated_path_keeps_its_mount(self):
        ALIAS.touch()
        with overlay(REFERENCE, ALIAS):
            with overlay():
                self.assertLaunch()
                self.assertEqual(target_mount_count(), 0)
                self.assertTrue(any(record[4] == str(ALIAS) for record in mountinfo()))

    def test_unrecognized_wrapper_inode_is_refused(self):
        shutil.copy2("one-shot-fixture", str(ALIAS))
        arm()
        with overlay(ALIAS):
            self.assertRefused()
            self.assertEqual(target_mount_count(), 1)
            self.assertTrue(MARKER.exists())

    def test_concurrent_invocations_activate_at_most_once(self):
        arm()
        with overlay():
            children = []
            try:
                for _ in range(12):
                    children.append(subprocess.Popen(
                        ARGS, executable=str(TARGET), env=ENV, universal_newlines=True,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    ))
                outputs = []
                for child in children:
                    output, errors = child.communicate(timeout=5)
                    self.assertEqual(child.returncode, 0, errors)
                    self.assertEqual(errors, "")
                    outputs.append(output)
                self.assertCountEqual(outputs, [ACTIVE] + [BASELINE] * 11)
            finally:
                for child in children:
                    if child.poll() is None:
                        child.kill()
                    child.wait(timeout=5)
                    child.stdout.close()
                    child.stderr.close()
            self.assertEqual(target_mount_count(), 0)


if __name__ == "__main__":
    require_isolation()
    unittest.main(verbosity=2)
