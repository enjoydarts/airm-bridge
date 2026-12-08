#!/bin/sh
set -eu
export LC_ALL=C

refuse() {
    printf '%s\n' 'Invalid location rollout lock scope' >&2
    exit 64
}

[ "$#" -ge 3 ] && [ "$2" = -- ] || refuse
directory=$1
shift 2
case "$directory" in /*) :;; *) refuse;; esac
[ -d /proc/self/fd ] && command -v flock >/dev/null 2>&1 || refuse
uid=$(id -u) || refuse

directory_identity() {
    [ ! -L "$directory" ] && [ -d "$directory" ] &&
        [ "$(readlink -f "$directory")" = "$directory" ] || return 1
    stat -c '%d:%i:%u:%a' "$directory"
}

identity=$(directory_identity) || refuse
case "$identity" in *:"$uid":700) :;; *) refuse;; esac

# An unrelated user must be unable to rename the path holding the lock.
ancestor=${directory%/*}
while [ -n "$ancestor" ]; do
    info=$(stat -c '%u:%a' "$ancestor") || refuse
    case "$info" in 0:*|"$uid":*) :;; *) refuse;; esac
    mode=${info#*:}
    case "$mode" in ''|*[!0-7]*) refuse;; esac
    if [ "$((0$mode & 022))" -ne 0 ] && [ "$((0$mode & 01000))" -eq 0 ]; then refuse; fi
    ancestor=${ancestor%/*}
done

exec 8< "$directory"
[ "$(stat -Lc '%d:%i:%u:%a' /proc/self/fd/8)" = "$identity" ] || refuse
if ! flock -n 8; then
    printf '%s\n' 'Location rollout controller already holds the lock' >&2
    exit 75
fi
[ "$(directory_identity)" = "$identity" ] || refuse

# Use a dedicated directory distinct from the installer's managed directory.
# Reserve FD 8 in the controller and short-lived restoration children.
# Long-lived applications must start without this descriptor.
exec "$@"
