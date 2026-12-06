# Synthetic one-shot startup

The launcher is built only for `/tmp/airm-one-shot-fixture/app`. The kernel-supplied launch path must match exactly. The launcher requires a private `/tmp` tmpfs and a single private bind mount over the fixture. It checks the running executable's device, inode, and mount ID against the visible mount before detaching it. An unexpected launch path or mount layout causes a refusal without detaching anything. [Linux auxiliary vector](https://man7.org/linux/man-pages/man3/getauxval.3.html) · [Linux mount information](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html) · [Linux unmount semantics](https://man7.org/linux/man-pages/man2/umount2.2.html)

After detaching, the launcher checks that the target is back on the original tmpfs and executes it at its original path. It keeps the caller's `argv` and environment. Only the launch that detached the overlay may consume the fixed `0600` opt-in file. The file contains one `expires_ms=<deadline>` line with an absolute `CLOCK_BOOTTIME` deadline in milliseconds and a final newline. The remaining lease must be positive and no more than 30 seconds. The launcher may append `AIRM_SYNTHETIC_ONESHOT=1` if the lease is valid and the restored executable matches the fixture's hard-linked original. An absent, invalid, or expired marker, an unknown original inode, or a failed activation attempt uses the ordinary launch. A caller-provided value for the indicator is preserved. The indicator is for the harness and carries no authority. [Linux boot-time clock](https://man7.org/linux/man-pages/man2/clock_gettime.2.html)

The synthetic trial also checks file descriptors that would survive `execve`. An inherited writable regular file, directory, socket, or an incomplete scan uses the ordinary startup path with its original descriptors. The harness checks that ordinary startup still writes to a socket supplied as standard output. A file or directory opened before the private mount still refers to the original cache after the mount changes. A socket retained across startup can still reach its existing peer. [Linux exec semantics](https://man7.org/linux/man-pages/man2/execve.2.html) · [Linux openat](https://man7.org/linux/man-pages/man2/open.2.html)

The synthetic `wrapper --guard` mode checks the original file and installs the fixture overlay itself. It holds an open reference to its mount, then reports `ready` and waits for the same deadline. At expiry, it removes its marker and detaches only the mount it installed if that mount is still present. Inability to report readiness triggers immediate cleanup. The guard and launcher serialize changes through an advisory lock on the private fixture directory. Run the guard in a separate session when testing controller termination. [Linux absolute sleeps](https://man7.org/linux/man-pages/man2/clock_nanosleep.2.html) · [Linux advisory locks](https://man7.org/linux/man-pages/man2/flock.2.html)

The harness owns the private fixture directory. Its inode check assumes this trusted setup and cannot detect in-place edits to the reference. The mount check and lazy detach are separate syscalls. Guard termination and noncooperating edits to the namespace require independent recovery. Device testing of the timed guard and watchdog recovery requires approved validation.

The package test builds a synthetic shared library and checks its manifest and SHA-256 pin independently in the Python harness. The ordinary release installer stages the package in a disposable fake root under the fixture directory and leaves its startup selector disabled. Adding a second line, `release=fixture`, to the lease opts one launch into the package test.

After the guarded detach, the launcher takes the release manager's directory lock in shared mode and checks that its disabled selector names the build-pinned release as current. It opens the exact installed library, requires the path components to stay on the private tmpfs, rejects symlinks, and compares the library bytes with the build's embedded copy. It passes the opened file on descriptor 64 and appends `AIRM_SYNTHETIC_ONESHOT=release` without replacing caller values. The restored fixture checks the bytes again and uses `dlopen` on that descriptor. An absent or expired lease, rollback to another release, changed or missing library, occupied handoff descriptor, or caller-supplied indicator uses the ordinary startup path. The launcher and fixture assume the harness controls the root-owned private directory during the launch. [Dynamic loading](https://man7.org/linux/man-pages/man3/dlopen.3.html)

## Run the harness

From the repository root, use a local ARM64 `airm-bridge-observation:local` image from the existing device lab build. The command transfers the fixture sources and release installer through standard input. `SYS_ADMIN` enables the test mounts inside the disposable container, and the outer timeout caps the harness at 45 seconds before its five-second kill deadline. The binaries use the image's dynamically linked glibc under the LGPL. [Docker network isolation](https://docs.docker.com/engine/network/drivers/none/) · [glibc copy conditions](https://sourceware.org/glibc/manual/latest/html_node/Copying.html)

```sh
set -o pipefail
COPYFILE_DISABLE=1 tar --format ustar -C device -cf - \
  one-shot/Makefile one-shot/launcher.c one-shot/fixture-app.c \
  one-shot/fixture-dso.c one-shot/check.py scripts/release/release.sh | \
  docker run --rm -i --platform linux/arm64 --pull never --network none \
    --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=0700 \
    --cap-drop ALL --cap-add SYS_ADMIN --security-opt no-new-privileges \
    --memory 512m --pids-limit 64 airm-bridge-observation:local \
    /bin/sh -ec 'mkdir /tmp/source && tar --no-same-owner -xf - -C /tmp/source && timeout -k 5s 45s make -C /tmp/source/one-shot check'
```

The harness checks executable path, process name, arguments, and environment against a direct fixture launch. It also tests marker expiry and concurrent starts, refusals for unrelated wrappers and stacked or shared overlays, and guarded cleanup after controller termination or loss of the readiness pipe. It confirms that a replacement mount of the same file and a mount at an unrelated path are both preserved.

The cache test bind-mounts a tmpfs copy of a synthetic weather cache in a private child namespace. The child uses a directory alias to overwrite, add, and delete entries. The parent checks its original cache and mount table while the child runs and after the child exits. Both processes also insert and read records in the same synthetic SQLite sensor database in WAL mode. Device validation still needs to identify the weather application's write paths and any writes it requests from other processes.

On the hosted Ubuntu runner, the default Docker AppArmor profile blocks the bind mount. CI overrides that profile for the disposable test container on pushes to `main`. The container retains its network, filesystem, capability, and process limits. [Docker AppArmor profiles](https://docs.docker.com/engine/security/apparmor/)
