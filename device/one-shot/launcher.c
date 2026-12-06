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

static const char target_path[] = FIXTURE_ROOT "/" TARGET_NAME;
static const char wrapper_path[] = FIXTURE_ROOT "/wrapper";
static const char marker_name[] = "activate";
static const char deadline_prefix[] = "expires_ms=";
static const uint64_t maximum_lease_ms = 30000;
static char indicator[] = "AIRM_SYNTHETIC_ONESHOT=1";
extern char **environ;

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

static uint64_t active_deadline(int fd) {
    char content[32];
    const size_t prefix_length = sizeof(deadline_prefix) - 1;
    ssize_t bytes = read(fd, content, sizeof(content));
    if (bytes <= (ssize_t)prefix_length + 1 || bytes >= (ssize_t)sizeof(content) ||
        memcmp(content, deadline_prefix, prefix_length) != 0 || content[bytes - 1] != '\n') {
        return 0;
    }
    uint64_t deadline = 0;
    for (size_t i = prefix_length; i < (size_t)bytes - 1; ++i) {
        if (content[i] < '0' || content[i] > '9') {
            return 0;
        }
        deadline = deadline * 10 + (unsigned)(content[i] - '0');
    }
    uint64_t now = boottime_ms();
    return now != 0 && deadline > now && deadline - now <= maximum_lease_ms ? deadline : 0;
}

static bool consume_marker(int root) {
    struct stat status;
    int fd = open_marker(root, &status);
    if (fd < 0) {
        return false;
    }
    uint64_t deadline = active_deadline(fd);
    close(fd);
    return unlinkat(root, marker_name, 0) == 0 && deadline != 0;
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

static char **activated_environment(void) {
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
        augmented[count] = indicator;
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
    uint64_t deadline = active_deadline(lease);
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

    if (detached && consume_marker(root)) {
        struct stat reference;
        unsigned reference_id;
        if (read_fixture_file(root, "original", &reference, &reference_id) &&
            reference_id == root_id && same_inode(&original, &reference) &&
            trial_descriptors_are_safe()) {
            char **environment = activated_environment();
            if (environment != NULL) {
                execve(target_path, argv, environment);
                free(environment);
            }
        }
    }

    execve(target_path, argv, environ);
    fputs("Synthetic one-shot launcher could not execute the restored fixture.\n", stderr);
    return 126;
}
