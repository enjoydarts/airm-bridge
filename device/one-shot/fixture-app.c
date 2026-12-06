#define _POSIX_C_SOURCE 200809L
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#define RELEASE_FD 64
#define RELEASE_FD_PATH "/proc/self/fd/64"

extern char **environ;
extern const unsigned char _binary_fixture_bundle_libairm_observe_so_start[];
extern const unsigned char _binary_fixture_bundle_libairm_observe_so_end[];

static void report_installed_release(void) {
    const char *indicator = getenv("AIRM_SYNTHETIC_ONESHOT");
    if (indicator == NULL || strcmp(indicator, "release") != 0) {
        return;
    }
    const unsigned char *expected = _binary_fixture_bundle_libairm_observe_so_start;
    size_t size = (uintptr_t)_binary_fixture_bundle_libairm_observe_so_end - (uintptr_t)expected;
    struct stat status;
    if (fstat(RELEASE_FD, &status) != 0 || !S_ISREG(status.st_mode) || status.st_uid != 0 ||
        (status.st_mode & 07777) != 0600 || status.st_nlink != 1 ||
        status.st_size < 0 || (uintmax_t)status.st_size != size) {
        return;
    }
    void *bytes = mmap(NULL, size, PROT_READ, MAP_PRIVATE, RELEASE_FD, 0);
    if (bytes == MAP_FAILED) {
        return;
    }
    int matching = memcmp(bytes, expected, size) == 0;
    munmap(bytes, size);
    if (!matching) {
        return;
    }
    void *library = dlopen(RELEASE_FD_PATH, RTLD_NOW | RTLD_LOCAL);
    if (library != NULL) {
        const char *(*artifact_name)(void) = dlsym(library, "airm_fixture_release");
        if (artifact_name != NULL) {
            printf("release=%s\n", artifact_name());
        }
        dlclose(library);
    }
}

int main(int argc, char *argv[]) {
    char path[512];
    ssize_t length = readlink("/proc/self/exe", path, sizeof(path) - 1);
    if (length < 0) {
        return 1;
    }
    path[length] = '\0';

    FILE *comm = fopen("/proc/self/comm", "r");
    char name[32];
    if (comm == NULL || fgets(name, sizeof(name), comm) == NULL || fclose(comm) != 0) {
        return 1;
    }

    printf("exe=%s\ncomm=%s", path, name);
    for (int i = 0; i < argc; i++) {
        printf("argv=%s\n", argv[i]);
    }
    for (char **entry = environ; *entry != NULL; entry++) {
        printf("env=%s\n", *entry);
    }
    report_installed_release();
    return 0;
}
