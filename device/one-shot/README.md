# Synthetic one-shot startup

The launcher is built only for `/tmp/airm-one-shot-fixture/app`. The kernel-supplied launch path must match exactly. The launcher requires a private `/tmp` tmpfs and a single private bind mount over the fixture. It checks the running executable's device, inode, and mount ID against the visible mount before detaching it. An unexpected launch path or mount layout causes a refusal without detaching anything. [Linux auxiliary vector](https://man7.org/linux/man-pages/man3/getauxval.3.html) · [Linux mount information](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html) · [Linux unmount semantics](https://man7.org/linux/man-pages/man2/umount2.2.html)

After detaching, the launcher checks that the target is back on the original tmpfs and executes it at its original path. It keeps the caller's `argv` and environment. Only the launch that detached the overlay may consume the fixed `0600` opt-in file. It may append `AIRM_SYNTHETIC_ONESHOT=1` if the restored executable matches the fixture's hard-linked original. An absent or invalid marker, an unknown original inode, or a failed activation attempt uses the ordinary launch. A caller-provided value for the indicator is preserved. The indicator is for the harness and carries no authority.

The harness owns the private fixture directory and waits for its launches before changing mounts or files there. The inode check assumes this trusted setup and cannot detect in-place edits to the reference. The mount check and lazy detach are separate syscalls. Device kernel and loader behavior, binary hash validation, watchdog recovery, and launcher integration remain unverified.

## Run the harness

From the repository root, use a local ARM64 `airm-bridge-observation:local` image from the existing device lab build. The command transfers only the four fixture sources through standard input. `SYS_ADMIN` enables the test mounts inside the disposable container, and the outer timeout caps the harness at 45 seconds before its five-second kill deadline. The binaries use the image's dynamically linked glibc under the LGPL. [Docker network isolation](https://docs.docker.com/engine/network/drivers/none/) · [glibc copy conditions](https://sourceware.org/glibc/manual/latest/html_node/Copying.html)

```sh
set -o pipefail
COPYFILE_DISABLE=1 tar --format ustar -C device/one-shot -cf - \
  Makefile launcher.c fixture-app.c check.py | \
  docker run --rm -i --platform linux/arm64 --pull never --network none \
    --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,mode=0700 \
    --cap-drop ALL --cap-add SYS_ADMIN --security-opt no-new-privileges \
    --memory 512m --pids-limit 64 airm-bridge-observation:local \
    /bin/sh -ec 'mkdir /tmp/source && tar --no-same-owner -xf - -C /tmp/source && timeout -k 5s 45s make -C /tmp/source check'
```

The harness checks executable path, process name, arguments, and environment against a direct fixture launch. It also checks marker consumption and concurrent starts, refusals for unrelated wrappers and stacked or shared overlays, and preservation of an unrelated mount.

On the hosted Ubuntu runner, the default Docker AppArmor profile blocks the bind mount. CI overrides that profile for the disposable test container on pushes to `main`. The container retains its network, filesystem, capability, and process limits. [Docker AppArmor profiles](https://docs.docker.com/engine/security/apparmor/)
