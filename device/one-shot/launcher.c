#define _GNU_SOURCE
#include <fcntl.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/auxv.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <unistd.h>

#define FIXTURE_ROOT "/tmp/airm-one-shot-fixture"
#define TARGET_NAME "app"

static const char target_path[] = FIXTURE_ROOT "/" TARGET_NAME;
static const char marker_name[] = "activate";
static const char marker_contents[] = "activate\n";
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

static bool consume_marker(int root) {
    int fd = openat(root, marker_name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd < 0) {
        return false;
    }
    struct stat status;
    bool trusted = fstat(fd, &status) == 0 && trusted_regular(&status) &&
                   (status.st_mode & 0777) == 0600 && status.st_nlink == 1;
    char content[sizeof(marker_contents)];
    ssize_t bytes = trusted ? read(fd, content, sizeof(content)) : -1;
    close(fd);
    return trusted && unlinkat(root, marker_name, 0) == 0 &&
           bytes == (ssize_t)sizeof(marker_contents) - 1 &&
           memcmp(content, marker_contents, sizeof(marker_contents) - 1) == 0;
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

int main(int argc, char *argv[]) {
    (void)argc;
    const char *invocation = (const char *)getauxval(AT_EXECFN);
    if (invocation == NULL || strcmp(invocation, target_path) != 0) {
        return refuse();
    }

    int root = open(FIXTURE_ROOT, O_RDONLY | O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC);
    struct stat root_status;
    if (root < 0 || fstat(root, &root_status) != 0 || root_status.st_uid != 0 ||
        (root_status.st_mode & 0777) != 0700) {
        return refuse();
    }
    unsigned root_id = mount_id(root);
    int executable = open("/proc/self/exe", O_PATH | O_CLOEXEC);
    struct stat self, wrapper;
    unsigned wrapper_id;
    unsigned self_id = executable >= 0 ? mount_id(executable) : 0;
    if (root_id == 0 || self_id == 0 || self_id == root_id || fstat(executable, &self) != 0 ||
        !read_fixture_file(root, "wrapper", &wrapper, &wrapper_id) || wrapper_id != root_id ||
        !same_inode(&self, &wrapper)) {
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
            reference_id == root_id && same_inode(&original, &reference)) {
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
