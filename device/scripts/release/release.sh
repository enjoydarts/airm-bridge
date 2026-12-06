#!/bin/sh
# Stage AirM-Bridge artifacts only. The caller supplies independently verified
# release metadata and the operator-confirmed model. Startup stays disabled.
set -eu
umask 077
LC_ALL=C
CDPATH=
export LC_ALL CDPATH

fail() {
    printf 'airm-bridge: %s\n' "$1" >&2
    exit 1
}

usage() {
    fail 'Usage: release.sh install ROOT MODEL FIRMWARE BUNDLE MANIFEST_SHA256 | rollback ROOT MODEL FIRMWARE | uninstall ROOT'
}

exists() {
    [ -e "$1" ] || [ -L "$1" ]
}

plain_file() {
    [ ! -L "$1" ] && [ -f "$1" ]
}

plain_dir() {
    [ ! -L "$1" ] && [ -d "$1" ]
}

physical_path() (
    cd -P "$1" && printf '%s.' "$PWD"
)

owner_mode() {
    # BusyBox and GNU use -c. BSD stat is useful for the same fake-root tests.
    stat -c '%u:%a' "$1" 2>/dev/null || stat -f '%u:%Lp' "$1" 2>/dev/null
}

private_dir() {
    plain_dir "$1" && [ "$(owner_mode "$1")" = "$owner:700" ]
}

private_file() {
    plain_file "$1" && [ "$(owner_mode "$1")" = "$owner:$2" ]
}

secure_parent() {
    plain_dir "$1" || fail 'Invalid device data directory'
    case $(owner_mode "$1") in
        "$owner":[0-7][0145][0145]|"$owner":[0-7][0-7][0145][0145]) ;;
        *) fail 'Device data directory must be owned by the caller and protected from writes by others' ;;
    esac
}

valid_digest() {
    [ "${#1}" -eq 64 ] || return 1
    case $1 in
        *[!0-9a-f]*) return 1 ;;
    esac
}

digest_file() {
    checksum=$(sha256sum < "$1") || return 1
    printf '%s\n' "${checksum%% *}"
}

expect_digest() {
    checked_digest=$(digest_file "$1") || fail 'Unable to calculate a file digest'
    [ "$checked_digest" = "$2" ] || fail "$3"
}

read_manifest() {
    stock_digest=
    hook_digest=
    agent_digest=
    IFS= read -r manifest_line && [ "$manifest_line" = 'airm-bridge-release-v1' ] \
        || fail 'Invalid manifest version'
    IFS= read -r manifest_line && [ "$manifest_line" = 'model CGS2' ] \
        || fail 'Invalid manifest model'
    IFS= read -r manifest_line && [ "$manifest_line" = 'firmware 4.5.6_0175' ] \
        || fail 'Invalid manifest firmware'
    IFS= read -r manifest_line || fail 'Missing stock application digest'
    stock_digest=${manifest_line#stock-sha256 }
    [ "$manifest_line" = "stock-sha256 $stock_digest" ] && valid_digest "$stock_digest" \
        || fail 'Invalid stock application digest'

    while IFS= read -r manifest_line || [ -n "$manifest_line" ]; do
        artifact_fields=${manifest_line#artifact }
        artifact_digest=${artifact_fields%% *}
        artifact_name=${artifact_fields#* }
        [ "$manifest_line" = "artifact $artifact_digest $artifact_name" ] \
            && valid_digest "$artifact_digest" || fail 'Invalid artifact entry'
        case $artifact_name in
            libairm-observe.so)
                [ -z "$hook_digest" ] || fail 'Duplicate artifact'
                hook_digest=$artifact_digest ;;
            airm-bridge-agent)
                [ -z "$agent_digest" ] || fail 'Duplicate artifact'
                agent_digest=$artifact_digest ;;
            *) fail 'Unsupported artifact name' ;;
        esac
    done
    [ -n "$hook_digest" ] || fail 'Missing libairm-observe.so artifact'
}

verify_firmware() {
    plain_dir "$root/oem" && plain_dir "$root/oem/etc" && plain_file "$firmware_path" \
        || fail 'Invalid stock firmware metadata path'
    firmware_info=$(stat -c '%u:%g:%a:%s' "$firmware_path" 2>/dev/null ||
        stat -f '%u:%g:%Lp:%z' "$firmware_path" 2>/dev/null) || fail 'Unable to inspect stock firmware metadata'
    case ${firmware_info%:*} in
        "$owner":*:[0-7][0145][0145]|0:0:[0-7][0-7][0145]) ;;
        *) fail 'Unsafe stock firmware metadata ownership or mode' ;;
    esac
    firmware_size=${firmware_info##*:}
    [ "$firmware_size" -gt 0 ] && [ "$firmware_size" -le 4096 ] \
        || fail 'Invalid stock firmware metadata size'
    text_size=$(tr -d '\000' < "$firmware_path" | wc -c)
    [ "$text_size" -eq "$firmware_size" ] || fail 'Invalid stock firmware metadata contents'

    # Parse the firmware field as data. Never source the vendor's release file.
    awk -v version="$firmware" '
        /^CLEARGRASS_VERSION=/ {
            count++
            if ($0 == "CLEARGRASS_VERSION=" version || $0 == "CLEARGRASS_VERSION=\"" version "\"") matches++
        }
        END { exit !(count == 1 && matches == 1) }
    ' "$firmware_path" || fail 'Unsupported or ambiguous stock firmware version'
}

verify_device() {
    verify_firmware
    plain_dir "$root/oem" && plain_dir "$root/oem/bin" && plain_file "$stock" \
        || fail 'Invalid stock application path'
    expect_digest "$stock" "$stock_digest" 'Stock application digest mismatch'
}

read_pinned_manifest() {
    plain_file "$1" || fail 'Invalid release manifest'
    expect_digest "$1" "$2" 'Manifest digest mismatch'
    read_manifest < "$1"
}

copy_artifact() {
    plain_file "$bundle/$1" || fail 'Invalid artifact source'
    cp "$bundle/$1" "$2" || fail 'Unable to stage artifact'
    chmod "$3" "$2" || fail 'Unable to set artifact permissions'
    expect_digest "$2" "$4" 'Artifact digest mismatch'
}

verify_release() {
    private_dir "$1" && private_file "$1/manifest" 600 || fail 'Invalid stored release directory'
    read_pinned_manifest "$1/manifest" "$2"
    verify_device
    private_dir "$1/lib" && private_file "$1/lib/libairm-observe.so" 600 \
        || fail 'Invalid stored library permissions or path'
    expect_digest "$1/lib/libairm-observe.so" "$hook_digest" 'Artifact digest mismatch'
    if [ -n "$agent_digest" ]; then
        private_dir "$1/bin" && private_file "$1/bin/airm-bridge-agent" 700 \
            || fail 'Invalid stored agent permissions or path'
        expect_digest "$1/bin/airm-bridge-agent" "$agent_digest" 'Artifact digest mismatch'
    fi
}

no_entries_except() (
    scan_dir=$1
    shift
    for scan_entry in "$scan_dir"/* "$scan_dir"/.[!.]* "$scan_dir"/..?*; do
        if exists "$scan_entry"; then
            for allowed_path do
                [ "$scan_entry" = "$allowed_path" ] && continue 2
            done
            return 1
        fi
    done
    return 0
)

transaction_guard() {
    # The sentinel preserves trailing newlines in an unrecognized link target.
    [ -L "$lock_guard" ] &&
        marker=$(readlink -n "$lock_guard" && printf '.') &&
        [ "$marker" = "$transaction_name." ]
}

recognized_layout() {
    private_file "$layout" 600 && [ "$(cat "$layout")" = 'airm-bridge-layout-v1' ]
}

known_scratch_dir() {
    ! exists "$1" || { private_dir "$1" && no_entries_except "$@"; }
}

discard_interrupted_transaction() {
    known_scratch_dir "$lock" "$stage" "$lock/state" "$lock/layout" "$lock/pid" &&
        known_scratch_dir "$stage" "$stage/manifest" "$stage/lib" "$stage/bin" &&
        known_scratch_dir "$stage/lib" "$stage/lib/libairm-observe.so" &&
        known_scratch_dir "$stage/bin" "$stage/bin/airm-bridge-agent" ||
        fail 'Unrecognized release transaction'
    for scratch_file in "$lock/state" "$lock/layout" "$lock/pid" "$stage/manifest" \
        "$stage/lib/libairm-observe.so" "$stage/bin/airm-bridge-agent"; do
        ! exists "$scratch_file" || plain_file "$scratch_file" || fail 'Unrecognized release transaction'
    done
    rm -f "$lock/state" "$lock/layout" "$lock/pid" "$stage/manifest" \
        "$stage/lib/libairm-observe.so" "$stage/bin/airm-bridge-agent" ||
        fail 'Unable to discard interrupted release files'
    for scratch_dir in "$stage/lib" "$stage/bin" "$stage" "$lock"; do
        ! exists "$scratch_dir" || rmdir "$scratch_dir" || fail 'Unable to remove interrupted release directory'
    done
}

locked_directory_is_current() {
    opened=$(stat -Lc '%d:%i' /proc/self/fd/9) &&
        current_path=$(stat -c '%d:%i' "$managed_path") &&
        [ "$opened" = "$current_path" ] &&
        private_dir "$managed_path"
}

set_managed_paths() {
    releases=$managed/releases
    layout=$managed/.layout
    state=$managed/state
    lock_guard=$managed/.lock
    lock=$lock_guard
    stage=$lock/stage
}

claim_kernel_lock() {
    # Holding this descriptor keeps the lock until the installer and its children exit.
    exec 9< "$managed_path"
    flock -n 9 || fail 'Another release operation holds the managed directory lock'
    locked_directory_is_current || fail 'Managed directory changed during lock acquisition'

    # Keep writes and cleanup on the locked inode even if its visible path is moved.
    managed=/proc/self/fd/9
    set_managed_paths
    lock=$managed/$transaction_name
    stage=$lock/stage
    if exists "$lock_guard"; then
        transaction_guard || fail 'Another release operation holds the managed directory lock'
        if exists "$layout"; then
            recognized_layout || fail 'Unrecognized managed directory'
        else
            no_entries_except "$managed" "$lock" "$lock_guard" || fail 'Unrecognized managed directory'
        fi
        discard_interrupted_transaction
    else
        ! exists "$lock" || fail 'Unrecognized release transaction'
        # Reserve the name that older installers use for their directory lock.
        ln -sT "$transaction_name" "$lock_guard" 2>/dev/null ||
            fail 'Another release operation holds the managed directory lock'
    fi
    locked_directory_is_current || fail 'Managed directory changed during lock acquisition'
    kernel_lock=yes
}

cleanup() {
    rm -rf "$stage"
    rm -f "$lock/state" "$lock/layout" "$lock/pid"
    if [ "$created_layout" = yes ] && ! exists "$state"; then
        rmdir "$releases" 2>/dev/null || :
        if no_entries_except "$managed" "$lock" "$lock_guard" "$layout"; then
            rm -f "$layout"
            prune_managed=$created_managed
        fi
    fi
    if rmdir "$lock" 2>/dev/null && [ "$kernel_lock" = yes ] && transaction_guard; then
        rm -f "$lock_guard"
    fi
    if [ "$prune_managed" = yes ] && { [ "$kernel_lock" = no ] || locked_directory_is_current; }; then
        rmdir "$managed_path" 2>/dev/null || :
    fi
}

lock_managed() {
    private_dir "$managed" || fail 'Invalid managed directory'
    if [ -d /proc/self/fd ] && command -v flock >/dev/null 2>&1; then
        claim_kernel_lock
    fi
    mkdir "$lock" 2>/dev/null || fail 'Another release operation holds the managed directory lock'
    trap cleanup 0
    trap 'exit 1' HUP INT TERM
    printf '%s\n' "$$" > "$lock/pid" || fail 'Unable to record release lock owner'

    if exists "$layout"; then
        recognized_layout || fail 'Unrecognized managed directory'
        return
    fi
    no_entries_except "$managed" "$lock" "$lock_guard" || fail 'Unrecognized managed directory'
    if [ "$action" = install ]; then
        printf 'airm-bridge-layout-v1\n' > "$lock/layout" \
            && mv "$lock/layout" "$layout" || fail 'Unable to initialize managed directory'
        created_layout=yes
    fi
}

read_state() {
    current=
    previous=
    if exists "$state"; then
        private_file "$state" 600 || fail 'Invalid release state'
        {
            IFS= read -r setting && [ "$setting" = 'enabled=false' ] || fail 'Invalid release state'
            IFS= read -r setting || fail 'Invalid release state'
            current=${setting#current=}
            [ "$setting" = "current=$current" ] && valid_digest "$current" || fail 'Invalid release state'
            IFS= read -r setting || fail 'Invalid release state'
            previous=${setting#previous=}
            [ "$setting" = "previous=$previous" ] && [ "$current" != "$previous" ] \
                || fail 'Invalid release state'
            [ -z "$previous" ] || valid_digest "$previous" || fail 'Invalid release state'
            if IFS= read -r setting || [ -n "$setting" ]; then
                fail 'Invalid release state'
            fi
        } < "$state"
    fi
}

publish_state() {
    # Both references change in one rename on the managed filesystem.
    printf 'enabled=false\ncurrent=%s\nprevious=%s\n' "$1" "$2" > "$lock/state" \
        && mv -f "$lock/state" "$state" || fail 'Unable to publish release state'
}

remove_release() (
    # Check the directory's content address before claiming its well-known paths.
    private_dir "$1" && private_file "$1/manifest" 600 || exit 0
    [ "$(digest_file "$1/manifest")" = "$2" ] || exit 0
    read_manifest < "$1/manifest"
    if private_dir "$1/lib"; then
        if plain_file "$1/lib/libairm-observe.so"; then
            rm -f "$1/lib/libairm-observe.so" || exit 1
        fi
        rmdir "$1/lib" 2>/dev/null || :
    fi
    if [ -n "$agent_digest" ] && private_dir "$1/bin"; then
        if plain_file "$1/bin/airm-bridge-agent"; then
            rm -f "$1/bin/airm-bridge-agent" || exit 1
        fi
        rmdir "$1/bin" 2>/dev/null || :
    fi
    rm -f "$1/manifest" || exit 1
    rmdir "$1" 2>/dev/null || :
)

prune_releases() {
    for directory in "$releases"/*; do
        digest=${directory##*/}
        valid_digest "$digest" || continue
        [ "$digest" != "$1" ] && [ "$digest" != "$2" ] || continue
        remove_release "$directory" "$digest" || return 1
    done
}

install_release() {
    read_state
    mkdir "$stage" && mkdir "$stage/lib" || fail 'Unable to create release stage'
    plain_file "$bundle/manifest" && cp "$bundle/manifest" "$stage/manifest" \
        && chmod 600 "$stage/manifest" || fail 'Unable to stage release manifest'
    read_pinned_manifest "$stage/manifest" "$pin"
    verify_device
    copy_artifact libairm-observe.so "$stage/lib/libairm-observe.so" 600 "$hook_digest"
    if [ -n "$agent_digest" ]; then
        mkdir "$stage/bin" || fail 'Unable to stage agent directory'
        copy_artifact airm-bridge-agent "$stage/bin/airm-bridge-agent" 700 "$agent_digest"
    fi

    if ! exists "$releases"; then
        mkdir "$releases" || fail 'Unable to create releases directory'
    fi
    private_dir "$releases" || fail 'Invalid releases directory'
    destination=$releases/$pin
    if exists "$destination"; then
        verify_release "$destination" "$pin"
    else
        mv "$stage" "$destination" || fail 'Unable to publish staged artifacts'
    fi

    if [ "$pin" != "$current" ]; then
        verify_device
        publish_state "$pin" "$current"
        previous=$current
        current=$pin
    fi
    prune_releases "$current" "$previous" || printf 'airm-bridge: Unable to discard an old release\n' >&2
}

rollback_release() {
    read_state
    [ -n "$previous" ] || fail 'No previous release'
    private_dir "$releases" || fail 'Invalid releases directory'
    verify_release "$releases/$previous" "$previous"
    verify_device
    publish_state "$previous" "$current"
}

uninstall_release() {
    if ! exists "$layout"; then
        return
    fi
    if exists "$state"; then
        private_file "$state" 600 || fail 'Invalid release state'
        rm -f "$state" || fail 'Unable to remove release state'
    fi
    if exists "$releases"; then
        private_dir "$releases" || fail 'Invalid releases directory'
        prune_releases '' '' || fail 'Unable to remove a release'
        rmdir "$releases" 2>/dev/null || :
    fi
    if no_entries_except "$managed" "$lock" "$lock_guard" "$layout"; then
        rm -f "$layout" || fail 'Unable to remove release layout marker'
        prune_managed=yes
    fi
}

[ "$#" -ge 2 ] || usage
action=$1
case $action in
    install) [ "$#" -eq 6 ] || usage ;;
    rollback) [ "$#" -eq 4 ] || usage ;;
    uninstall) [ "$#" -eq 2 ] || usage ;;
    *) usage ;;
esac
case $2 in /*) ;; *) fail 'ROOT must be an absolute device or test root' ;; esac
root=$(physical_path "$2") || fail 'Unable to open device root'
# The sentinel keeps shell command substitution from stripping path bytes.
root=${root%.}
root=${root%/}
owner=$(id -u) || fail 'Unable to identify release operator'
userdata=$root/userdata
custom=$userdata/custom
managed_path=$custom/airm-bridge
managed=$managed_path
stock=$root/oem/bin/QingSnow2App
firmware_path=$root/oem/etc/os-release
transaction_name=.release-transaction
set_managed_paths
kernel_lock=no
created_managed=no
created_layout=no
prune_managed=no

if [ "$action" != uninstall ]; then
    [ "$3" = CGS2 ] || fail 'Unsupported device model'
    [ "$4" = 4.5.6_0175 ] || fail 'Unsupported firmware'
    firmware=$4
    verify_firmware
fi
if [ "$action" = install ]; then
    pin=$6
    valid_digest "$pin" || fail 'Invalid manifest digest pin'
    case $5 in /*) bundle_path=$5 ;; *) bundle_path=$PWD/$5 ;; esac
    bundle=$(physical_path "$bundle_path") || fail 'Unable to open release bundle'
    bundle=${bundle%.}
fi

if [ "$action" != install ] && ! exists "$userdata"; then
    [ "$action" = uninstall ] && exit 0
    fail 'No previous release'
fi
secure_parent "$userdata"
if ! exists "$custom" && [ "$action" = install ]; then
    mkdir "$custom" 2>/dev/null || plain_dir "$custom" || fail 'Unable to create device custom directory'
fi
if exists "$custom"; then
    secure_parent "$custom"
fi
if ! exists "$managed"; then
    case $action in
        install)
            if mkdir "$managed" 2>/dev/null; then
                created_managed=yes
            else
                plain_dir "$managed" || fail 'Unable to create managed directory'
            fi ;;
        rollback) fail 'No previous release' ;;
        uninstall) exit 0 ;;
    esac
fi
lock_managed
case $action in
    install) install_release ;;
    rollback) rollback_release ;;
    uninstall) uninstall_release ;;
esac
