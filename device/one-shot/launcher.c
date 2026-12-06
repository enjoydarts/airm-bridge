#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/file.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define FIXTURE_ROOT "/tmp/airm-one-shot-fixture"
#define TARGET_NAME "app"
#define RELEASE_FD 64

static const char target_path[] = FIXTURE_ROOT "/" TARGET_NAME;
static const char wrapper_path[] = FIXTURE_ROOT "/wrapper";
static const char marker_name[] = "activate";
static const char deadline_prefix[] = "expires_ms=";
static const char release_line[] = "release=fixture\n";
static const uint64_t maximum_lease_ms = 30000;
static char indicator[] = "AIRM_SYNTHETIC_ONESHOT=1";
static char release_indicator[] = "AIRM_SYNTHETIC_ONESHOT=release";
extern char **environ;
extern const unsigned char _binary_fixture_bundle_libairm_observe_so_start[];
extern const unsigned char _binary_fixture_bundle_libairm_observe_so_end[];

enum mount_state { UNSAFE, RESTORED, OVERLAY };

static bool trusted_regular(const struct stat *status) {
    return S_ISREG(status->st_mode) && status->st_uid == 0 &&
           (status->st_mode & (S_ISUID | S_ISGID | 0022)) == 0;
}

static bool same_inode(const struct stat *first, const struct stat *second) {
    return first->st_dev == second->st_dev && first->st_ino == second->st_ino;
}

static unsigned mount_id(int fd) {
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/fdinfo/%d", fd);
    FILE *info = fopen(path, "re");
    if (info == NULL) {
        return 0;
    }
    unsigned id = 0;
    char line[128];
    while (fgets(line, sizeof(line), info) != NULL) {
        if (sscanf(line, "mnt_id:%u", &id) == 1) {
            break;
        }
    }
    fclose(info);
    return id;
}

static enum mount_state mount_state_at_target(unsigned root_id, unsigned self_id) {
    FILE *info = fopen("/proc/self/mountinfo", "re");
    if (info == NULL) {
        return UNSAFE;
    }
    char *line = NULL;
    size_t capacity = 0;
    bool private_tmp = false;
    bool matching_overlay = false;
    unsigned target_mounts = 0;

    while (getline(&line, &capacity, info) >= 0) {
        unsigned id, parent;
        char point[512], optional[32], filesystem[32];
        int fields = sscanf(line, "%u %u %*s %*s %511s %*s %31s %31s",
                            &id, &parent, point, optional, filesystem);
        if (fields != 5) {
            continue;
        }
        bool private_tmpfs = strcmp(optional, "-") == 0 && strcmp(filesystem, "tmpfs") == 0;
        if (id == root_id && strcmp(point, "/tmp") == 0) {
            private_tmp = private_tmpfs;
        }
        if (strcmp(point, target_path) == 0) {
            target_mounts++;
            matching_overlay = id == self_id && parent == root_id && private_tmpfs;
        }
    }
    bool complete = feof(info) && !ferror(info);
    free(line);
    fclose(info);

    if (!complete || !private_tmp) {
        return UNSAFE;
    }
    if (target_mounts == 0) {
        return RESTORED;
    }
    return target_mounts == 1 && matching_overlay ? OVERLAY : UNSAFE;
}

static bool read_fixture_file(int root, const char *name, struct stat *status, unsigned *id) {
    int fd = openat(root, name, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) {
        return false;
    }
    bool valid = fstat(fd, status) == 0 && trusted_regular(status);
    *id = valid ? mount_id(fd) : 0;
    close(fd);
    return *id != 0;
}

static int open_marker(int root, struct stat *status) {
    int fd = openat(root, marker_name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd >= 0 && (fstat(fd, status) != 0 || !trusted_regular(status) ||
        (status->st_mode & 0777) != 0600 || status->st_nlink != 1)) {
        close(fd);
        return -1;
    }
    return fd;
}

static uint64_t boottime_ms(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_BOOTTIME, &now) != 0) {
        return 0;
    }
    return (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
}

static uint64_t active_deadline(int fd, bool *release) {
    char content[64];
    const size_t prefix_length = sizeof(deadline_prefix) - 1;
    ssize_t bytes = read(fd, content, sizeof(content));
    if (bytes <= (ssize_t)prefix_length + 1 || bytes >= (ssize_t)sizeof(content) ||
        memcmp(content, deadline_prefix, prefix_length) != 0 || content[bytes - 1] != '\n') {
        return 0;
    }
    char *newline = memchr(content + prefix_length, '\n', (size_t)bytes - prefix_length);
    size_t end = (size_t)(newline - content);
    size_t trailer = (size_t)bytes - end - 1;
    *release = trailer == sizeof(release_line) - 1 &&
               memcmp(newline + 1, release_line, trailer) == 0;
    if (trailer != 0 && !*release) {
        return 0;
    }
    uint64_t deadline = 0;
    for (size_t i = prefix_length; i < end; ++i) {
        if (content[i] < '0' || content[i] > '9' || deadline > (UINT64_MAX - 9) / 10) {
            return 0;
        }
        deadline = deadline * 10 + (unsigned)(content[i] - '0');
    }
    uint64_t now = boottime_ms();
    return now != 0 && deadline > now && deadline - now <= maximum_lease_ms ? deadline : 0;
}

static uint64_t consume_marker(int root, bool *release) {
    struct stat status;
    int fd = open_marker(root, &status);
    if (fd < 0) {
        return 0;
    }
    uint64_t deadline = active_deadline(fd, release);
    close(fd);
    return unlinkat(root, marker_name, 0) == 0 ? deadline : 0;
}

static bool matches_built_library(int fd, const struct stat *status) {
    const unsigned char *expected = _binary_fixture_bundle_libairm_observe_so_start;
    size_t size = (uintptr_t)_binary_fixture_bundle_libairm_observe_so_end - (uintptr_t)expected;
    if (!trusted_regular(status) || (status->st_mode & 07777) != 0600 ||
        status->st_nlink != 1 || status->st_size < 0 || (uintmax_t)status->st_size != size) {
        return false;
    }
    for (size_t offset = 0; offset < size;) {
        unsigned char buffer[4096];
        size_t remaining = size - offset;
        ssize_t bytes = pread(fd, buffer, remaining < sizeof(buffer) ? remaining : sizeof(buffer), offset);
        if (bytes <= 0 || memcmp(buffer, expected + offset, (size_t)bytes) != 0) {
            return false;
        }
        offset += (size_t)bytes;
    }
    return true;
}

static int open_private_path(int root, unsigned root_id, const char *const directories[]) {
    int dir = root;
    for (size_t i = 0; directories[i] != NULL; ++i) {
        int next = openat(dir, directories[i], O_DIRECTORY | O_NOFOLLOW | O_RDONLY | O_CLOEXEC);
        if (dir != root) {
            close(dir);
        }
        struct stat status;
        if (next < 0) {
            return -1;
        }
        if (fstat(next, &status) != 0 || status.st_uid != 0 ||
            (status.st_mode & 0022) != 0 || mount_id(next) != root_id) {
            close(next);
            return -1;
        }
        dir = next;
    }
    return dir;
}

static bool selects_fixture_release(int managed, unsigned root_id) {
    static const char prefix[] = "enabled=false\ncurrent=" FIXTURE_RELEASE_PIN "\nprevious=";
    size_t prefix_size = sizeof(prefix) - 1;
    char state[sizeof(prefix) + 65];
    struct stat status;
    int fd = openat(managed, "state", O_NOFOLLOW | O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        return false;
    }
    bool trusted = fstat(fd, &status) == 0 && trusted_regular(&status) &&
                   (status.st_mode & 07777) == 0600 && status.st_nlink == 1 &&
                   mount_id(fd) == root_id;
    ssize_t count = trusted ? read(fd, state, sizeof(state)) : -1;
    close(fd);
    if (count < 0 || count != status.st_size ||
        ((size_t)count != prefix_size + 1 && (size_t)count != prefix_size + 65) ||
        memcmp(state, prefix, prefix_size) != 0 || state[count - 1] != '\n') {
        return false;
    }
    if ((size_t)count == prefix_size + 1) {
        return true;
    }
    const char *previous = state + prefix_size;
    return strspn(previous, "0123456789abcdef") == 64 &&
           memcmp(previous, FIXTURE_RELEASE_PIN, 64) != 0;
}

static int open_installed_library(int root, unsigned root_id, int *manager_lock) {
    static const char *const manager_path[] = {
        "release-root", "userdata", "custom", "airm-bridge", NULL,
    };
    static const char *const library_path[] = {"releases", FIXTURE_RELEASE_PIN, "lib", NULL};
    int managed = open_private_path(root, root_id, manager_path);
    if (managed < 0) {
        return -1;
    }
    *manager_lock = managed;
    if (flock(managed, LOCK_SH | LOCK_NB) != 0 || !selects_fixture_release(managed, root_id)) {
        return -1;
    }
    int dir = open_private_path(managed, root_id, library_path);
    if (dir < 0) {
        return -1;
    }
    int fd = openat(dir, "libairm-observe.so", O_NOFOLLOW | O_RDONLY | O_NONBLOCK | O_CLOEXEC);
    close(dir);
    if (fd < 0) {
        return -1;
    }
    struct stat status;
    int handoff = -1;
    if (fstat(fd, &status) == 0 && mount_id(fd) == root_id && matches_built_library(fd, &status)) {
        handoff = fcntl(fd, F_DUPFD, RELEASE_FD);
    }
    close(fd);
    if (handoff != RELEASE_FD && handoff >= 0) {
        close(handoff);
        handoff = -1;
    }
    return handoff;
}

static bool trial_descriptors_are_safe(void) {
    DIR *descriptors = opendir("/proc/self/fd");
    if (descriptors == NULL) {
        return false;
    }
    bool complete = false;
    for (;;) {
        errno = 0;
        struct dirent *entry = readdir(descriptors);
        if (entry == NULL) {
            complete = errno == 0;
            break;
        }
        if (entry->d_name[0] == '.') {
            continue;
        }
        char *end;
        long number = strtol(entry->d_name, &end, 10);
        if (*end != '\0' || number < 0 || number > INT_MAX) {
            break;
        }
        int fd = (int)number;
        int flags = fcntl(fd, F_GETFD);
        if (flags < 0) {
            break;
        }
        if ((flags & FD_CLOEXEC) != 0) {
            continue;
        }
        struct stat status;
        if (fstat(fd, &status) != 0 || S_ISDIR(status.st_mode) || S_ISSOCK(status.st_mode)) {
            break;
        }
        if (S_ISREG(status.st_mode)) {
            int access = fcntl(fd, F_GETFL);
            if (access < 0 || (access & O_ACCMODE) != O_RDONLY) {
                break;
            }
        }
    }
    closedir(descriptors);
    return complete;
}

static char **activated_environment(bool release) {
    if (getenv("AIRM_SYNTHETIC_ONESHOT") != NULL) {
        return NULL;
    }
    size_t count = 0;
    while (environ[count] != NULL) {
        count++;
    }
    char **augmented = calloc(count + 2, sizeof(*augmented));
    if (augmented != NULL) {
        memcpy(augmented, environ, count * sizeof(*augmented));
        augmented[count] = release ? release_indicator : indicator;
    }
    return augmented;
}

static int refuse(void) {
    fputs("Synthetic one-shot launcher refused the startup layout.\n", stderr);
    return 125;
}

static bool restored_original(int root, unsigned root_id, const struct stat *reference) {
    struct stat target;
    unsigned target_id;
    return read_fixture_file(root, TARGET_NAME, &target, &target_id) &&
           target_id == root_id && same_inode(reference, &target);
}

static void wait_until(uint64_t deadline) {
    struct timespec wake = {
        .tv_sec = (time_t)(deadline / 1000),
        .tv_nsec = (long)(deadline % 1000) * 1000000,
    };
    while (clock_nanosleep(CLOCK_BOOTTIME, TIMER_ABSTIME, &wake, NULL) == EINTR) {
    }
}

static int guard_fixture(int root, unsigned root_id, const struct stat *wrapper, unsigned self_id) {
    struct stat reference, marker;
    unsigned reference_id;
    if (self_id != root_id || mount_state_at_target(root_id, self_id) != RESTORED ||
        !read_fixture_file(root, "original", &reference, &reference_id) || reference_id != root_id ||
        same_inode(&reference, wrapper) || !restored_original(root, root_id, &reference) ||
        signal(SIGPIPE, SIG_IGN) == SIG_ERR) {
        return refuse();
    }
    int lease = open_marker(root, &marker);
    if (lease < 0) {
        return refuse();
    }
    bool release;
    uint64_t deadline = active_deadline(lease, &release);
    if (deadline == 0 || mount(wrapper_path, target_path, NULL, MS_BIND, NULL) != 0) {
        return refuse();
    }

    // Keep the mount referenced so a later mount cannot reuse this ID.
    int pinned = openat(root, TARGET_NAME, O_PATH | O_NOFOLLOW | O_CLOEXEC);
    unsigned pinned_id = pinned < 0 ? 0 : mount_id(pinned);
    struct stat mounted;
    if (pinned_id == 0 || fstat(pinned, &mounted) != 0 || !same_inode(&mounted, wrapper) ||
        mount_state_at_target(root_id, pinned_id) != OVERLAY) {
        return refuse();
    }

    if (flock(root, LOCK_UN) == 0 && puts("ready") >= 0 && fflush(stdout) == 0) {
        wait_until(deadline);
    }
    if (flock(root, LOCK_EX) != 0) {
        return refuse();
    }
    struct stat current_marker;
    bool marker_cleared = true;
    if (fstatat(root, marker_name, &current_marker, AT_SYMLINK_NOFOLLOW) == 0 &&
        same_inode(&marker, &current_marker)) {
        marker_cleared = unlinkat(root, marker_name, 0) == 0;
    }

    enum mount_state state = mount_state_at_target(root_id, pinned_id);
    if (state == OVERLAY) {
        if (umount2(target_path, MNT_DETACH | UMOUNT_NOFOLLOW) != 0) {
            return refuse();
        }
        state = mount_state_at_target(root_id, pinned_id);
    }
    return marker_cleared && state == RESTORED && restored_original(root, root_id, &reference) ? 0 : refuse();
}

int main(int argc, char *argv[]) {
    const char *invocation = (const char *)getauxval(AT_EXECFN);
    bool guard = invocation != NULL && strcmp(invocation, wrapper_path) == 0 &&
                 argc == 2 && strcmp(argv[1], "--guard") == 0;
    if (!guard && (invocation == NULL || strcmp(invocation, target_path) != 0)) {
        return refuse();
    }

    int root = open(FIXTURE_ROOT, O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC);
    struct stat root_status;
    if (root < 0 || fstat(root, &root_status) != 0 || root_status.st_uid != 0 ||
        (root_status.st_mode & 0777) != 0700 || flock(root, LOCK_EX) != 0) {
        return refuse();
    }
    unsigned root_id = mount_id(root);
    int executable = open("/proc/self/exe", O_PATH | O_CLOEXEC);
    struct stat self, wrapper;
    unsigned wrapper_id;
    unsigned self_id = executable >= 0 ? mount_id(executable) : 0;
    if (root_id == 0 || self_id == 0 || fstat(executable, &self) != 0 ||
        !read_fixture_file(root, "wrapper", &wrapper, &wrapper_id) || wrapper_id != root_id ||
        !same_inode(&self, &wrapper)) {
        return refuse();
    }
    if (guard) {
        return guard_fixture(root, root_id, &wrapper, self_id);
    }
    if (self_id == root_id) {
        return refuse();
    }

    bool detached = false;
    enum mount_state state = mount_state_at_target(root_id, self_id);
    if (state == OVERLAY) {
        struct stat visible;
        unsigned visible_id;
        if (read_fixture_file(root, TARGET_NAME, &visible, &visible_id) &&
            visible_id == self_id && same_inode(&self, &visible)) {
            // The isolated harness installs one overlay and waits for all launches before remounting.
            detached = umount2(target_path, MNT_DETACH | UMOUNT_NOFOLLOW) == 0;
        }
        state = mount_state_at_target(root_id, self_id);
    }

    struct stat original;
    unsigned original_id;
    if (state != RESTORED || !read_fixture_file(root, TARGET_NAME, &original, &original_id) ||
        original_id != root_id || same_inode(&self, &original)) {
        return refuse();
    }

    bool release = false;
    uint64_t deadline = detached ? consume_marker(root, &release) : 0;
    if (deadline != 0) {
        struct stat reference;
        unsigned reference_id;
        if (read_fixture_file(root, "original", &reference, &reference_id) &&
            reference_id == root_id && same_inode(&original, &reference) &&
            trial_descriptors_are_safe()) {
            char **environment = activated_environment(release);
            if (environment != NULL) {
                int manager_lock = -1;
                int library = release ? open_installed_library(root, root_id, &manager_lock) : -1;
                uint64_t now = boottime_ms();
                if (!release || (library >= 0 && now != 0 && now < deadline)) {
                    execve(target_path, argv, environment);
                }
                if (library >= 0) {
                    close(library);
                }
                if (manager_lock >= 0) {
                    close(manager_lock);
                }
                free(environment);
            }
        }
    }

    execve(target_path, argv, environ);
    fputs("Synthetic one-shot launcher could not execute the restored fixture.\n", stderr);
    return 126;
}
