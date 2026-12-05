#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <unistd.h>

extern char **environ;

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
    return 0;
}
