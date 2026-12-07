#include "observation-gate.h"

#include <QByteArray>
#include <QCryptographicHash>
#include <QFile>
#include <fcntl.h>
#include <linux/magic.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <time.h>
#include <unistd.h>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <utility>

#ifndef AIRM_DEVICE_STOCK_SHA256
#error "Build the device observer with the privately approved stock application SHA-256"
#endif
#ifndef AIRM_OBSERVE_EXECUTABLE
#define AIRM_OBSERVE_EXECUTABLE "/oem/bin/QingSnow2App"
#endif
#ifndef AIRM_OBSERVE_FIRMWARE
#define AIRM_OBSERVE_FIRMWARE "/oem/etc/os-release"
#endif
#ifndef AIRM_OBSERVE_DIRECTORY
#if defined(AIRM_DEVICE_LIVE)
#define AIRM_OBSERVE_DIRECTORY "/tmp/airm-bridge-live-weather"
#elif defined(AIRM_DEVICE_FIXTURE)
#define AIRM_OBSERVE_DIRECTORY "/tmp/airm-bridge-fixture-display"
#else
#define AIRM_OBSERVE_DIRECTORY "/tmp/airm-bridge-observe"
#endif
#endif

namespace airm_bridge {
namespace {

constexpr char expectedDigest[] = AIRM_DEVICE_STOCK_SHA256;
static_assert(sizeof(expectedDigest) == 65, "Use a 64-character stock SHA-256");
constexpr int fileFlags = O_CLOEXEC | O_NONBLOCK | O_NOFOLLOW;
constexpr quint64 maximumWindowMs = 30000;
#ifdef AIRM_DEVICE_DEFERRED_LIVE
constexpr char activationName[] = "activate";
#endif
#if defined(AIRM_DEVICE_LIVE)
constexpr char permitKind[] = "airm-bridge-live-weather-v1";
constexpr char payloadName[] = "device";
constexpr bool requireEmptyPayload = false;
#elif defined(AIRM_DEVICE_FIXTURE)
constexpr char permitKind[] = "airm-bridge-fixture-display-v1";
constexpr char payloadName[] = "fixture";
constexpr bool requireEmptyPayload = false;
#else
constexpr char permitKind[] = "airm-bridge-observe-v1";
constexpr char payloadName[] = "events";
constexpr bool requireEmptyPayload = true;
constexpr int maximumEvents = 64;
#endif

__attribute__((constructor)) void keepPreloadInThisProcess()
{
    const char *preload = std::getenv("LD_PRELOAD");
#if defined(AIRM_DEVICE_LIVE)
    const char scopedPreload[] = AIRM_OBSERVE_DIRECTORY "/libairm-device-live.so";
#elif defined(AIRM_DEVICE_FIXTURE)
    const char scopedPreload[] = AIRM_OBSERVE_DIRECTORY "/libairm-device-fixture.so";
#else
    const char scopedPreload[] = AIRM_OBSERVE_DIRECTORY "/libairm-device-observe.so";
#endif
    if (preload && std::strcmp(preload, scopedPreload) == 0) {
        unsetenv("LD_PRELOAD");
    }
}

class Fd {
public:
    explicit Fd(int fd) : fd_(fd) {}
    Fd(Fd &&other) noexcept : fd_(std::exchange(other.fd_, -1)) {}
    ~Fd() { if (fd_ >= 0) close(fd_); }
    int get() const { return fd_; }

private:
    int fd_;
};

struct Session {
    Fd permit;
    Fd payload;
    dev_t filesystem;
    quint64 expires;
#if defined(AIRM_DEVICE_LIVE)
    LiveDevice credentials;
#ifdef AIRM_DEVICE_DEFERRED_LIVE
    std::optional<Fd> activation{};
#endif
#ifdef AIRM_DEVICE_ONE_SHOT_LIVE
    bool claimed = false;
#endif
#elif defined(AIRM_DEVICE_FIXTURE)
    StagingFixture fixture;
#else
    int count = 0;
#endif
};

quint64 bootMs()
{
    timespec now{};
    if (clock_gettime(CLOCK_BOOTTIME, &now) != 0) return 0;
    return quint64(now.tv_sec) * 1000 + quint64(now.tv_nsec) / 1000000;
}

QByteArray readBounded(const Fd &file, int limit)
{
    QByteArray bytes(limit + 1, '\0');
    const auto size = read(file.get(), bytes.data(), size_t(bytes.size()));
    if (size <= 0 || size > limit) return {};
    bytes.resize(int(size));
    return bytes;
}

bool rootOwnedStockFile(const Fd &file)
{
    struct stat status{};
    // The approved firmware ships these files group-writable by group root.
    return fstat(file.get(), &status) == 0 && S_ISREG(status.st_mode) && status.st_uid == 0
        && (status.st_mode & (S_ISUID | S_ISGID | 0002)) == 0
        && ((status.st_mode & 0020) == 0 || status.st_gid == 0);
}

bool firmwareMatches()
{
    const Fd file(open(AIRM_OBSERVE_FIRMWARE, O_RDONLY | fileFlags));
    if (!rootOwnedStockFile(file)) return false;
    bool found = false;
    for (const auto &line : readBounded(file, 4096).split('\n')) {
        if (!line.startsWith("CLEARGRASS_VERSION=")) continue;
        if (found || (line != "CLEARGRASS_VERSION=4.5.6_0175" && line != "CLEARGRASS_VERSION=\"4.5.6_0175\"")) {
            return false;
        }
        found = true;
    }
    return found;
}

bool executableMatches()
{
    const char expectedPath[] = AIRM_OBSERVE_EXECUTABLE;
    QByteArray path(sizeof(expectedPath), '\0');
    const auto size = readlink("/proc/self/exe", path.data(), size_t(path.size()));
    if (size != ssize_t(sizeof(expectedPath) - 1) || path.left(int(size)) != expectedPath) return false;
    const Fd executable(open("/proc/self/exe", O_RDONLY | O_CLOEXEC | O_NONBLOCK));
    if (!rootOwnedStockFile(executable)) return false;
    QFile stream;
    QCryptographicHash hash(QCryptographicHash::Sha256);
    return stream.open(executable.get(), QIODevice::ReadOnly, QFileDevice::DontCloseHandle)
        && hash.addData(&stream) && hash.result().toHex() == expectedDigest;
}

bool privateFile(const Fd &file, dev_t filesystem, bool mustBeEmpty)
{
    struct stat status{};
    return fstat(file.get(), &status) == 0 && S_ISREG(status.st_mode)
        && status.st_dev == filesystem && status.st_uid == 0 && status.st_nlink == 1
        && (status.st_mode & 07777) == 0600 && (!mustBeEmpty || status.st_size == 0);
}

#ifdef AIRM_DEVICE_LIVE
bool sameNamedFile(const Fd &directory, const char *name, const Fd &file)
{
    struct stat current{}, pinned{};
    return fstatat(directory.get(), name, &current, AT_SYMLINK_NOFOLLOW) == 0
        && fstat(file.get(), &pinned) == 0 && S_ISREG(current.st_mode)
        && current.st_dev == pinned.st_dev && current.st_ino == pinned.st_ino;
}

bool liveFilesStillNamed(const Session &session)
{
    const Fd directory(open(AIRM_OBSERVE_DIRECTORY, O_RDONLY | O_DIRECTORY | fileFlags));
    struct stat status{};
    const bool permitAndDevice = fstat(directory.get(), &status) == 0 && status.st_uid == 0
        && (status.st_mode & 07777) == 0700
        && sameNamedFile(directory, "permit", session.permit)
        && sameNamedFile(directory, payloadName, session.payload);
#ifdef AIRM_DEVICE_DEFERRED_LIVE
    return permitAndDevice && (!session.activation ||
        (privateFile(*session.activation, session.filesystem, false)
         && sameNamedFile(directory, activationName, *session.activation)));
#else
    return permitAndDevice;
#endif
}
#endif

quint64 permitDeadline(const Fd &permit)
{
    const auto lines = readBounded(permit, 160).split('\n');
    if (lines.size() != 5 || lines.at(0) != permitKind || lines.at(1) != "model CGS2"
        || lines.at(2) != "pid " + QByteArray::number(getpid()) || !lines.at(4).isEmpty()) return 0;
    const QByteArray prefix("expires_ms ");
    if (!lines.at(3).startsWith(prefix)) return 0;
    const auto encoded = lines.at(3).mid(prefix.size());
    bool valid = false;
    const auto deadline = encoded.toULongLong(&valid);
    if (!valid || encoded != QByteArray::number(deadline)) return 0;
    const auto now = bootMs();
    return now != 0 && deadline > now && deadline - now <= maximumWindowMs ? deadline : 0;
}

std::unique_ptr<Session> openSession()
{
    if (geteuid() != 0) return {};
    const Fd directory(open(AIRM_OBSERVE_DIRECTORY, O_RDONLY | O_DIRECTORY | fileFlags));
    struct stat status{};
    struct statfs filesystem{};
    if (fstat(directory.get(), &status) != 0 || status.st_uid != 0 || (status.st_mode & 07777) != 0700
        || fstatfs(directory.get(), &filesystem) != 0 || filesystem.f_type != TMPFS_MAGIC) return {};

    Fd permit(openat(directory.get(), "permit", O_RDONLY | fileFlags));
#if defined(AIRM_DEVICE_LIVE) || defined(AIRM_DEVICE_FIXTURE)
    Fd payload(openat(directory.get(), payloadName, O_RDONLY | fileFlags));
#else
    Fd payload(openat(directory.get(), payloadName, O_WRONLY | O_APPEND | fileFlags));
#endif
    if (!privateFile(permit, status.st_dev, false) || !privateFile(payload, status.st_dev, requireEmptyPayload)) return {};
    const auto expires = permitDeadline(permit);
    if (expires == 0 || !firmwareMatches() || !executableMatches()) return {};
#if defined(AIRM_DEVICE_LIVE)
    auto credentials = parseLiveDeviceCredential(readBounded(payload, 255));
    if (!credentials) return {};
    return std::make_unique<Session>(Session{std::move(permit), std::move(payload), status.st_dev, expires,
                                             std::move(*credentials)});
#elif defined(AIRM_DEVICE_FIXTURE)
    auto fixture = parseStagingFixtureCredential(readBounded(payload, 255));
    if (!fixture) return {};
    return std::make_unique<Session>(Session{std::move(permit), std::move(payload), status.st_dev, expires,
                                             std::move(*fixture)});
#else
    return std::make_unique<Session>(Session{std::move(permit), std::move(payload), status.st_dev, expires});
#endif
}

std::mutex sessionLock;

std::unique_ptr<Session> &activeSession()
{
    static auto session = openSession();
    const auto now = bootMs();
    if (session && (now == 0 || now >= session->expires
        || !privateFile(session->permit, session->filesystem, false)
        || !privateFile(session->payload, session->filesystem, false))) {
        session.reset();
    }
#ifdef AIRM_DEVICE_LIVE
    if (session && !liveFilesStillNamed(*session)) session.reset();
#endif
    return session;
}

}

#if defined(AIRM_DEVICE_LIVE)
std::optional<LiveDevice> deviceLiveCredentials()
{
    const std::lock_guard<std::mutex> guard(sessionLock);
#ifdef AIRM_DEVICE_DEFERRED_LIVE
    const Fd directory(open(AIRM_OBSERVE_DIRECTORY, O_RDONLY | O_DIRECTORY | fileFlags));
    Fd activation(openat(directory.get(), activationName, O_RDONLY | fileFlags));
    if (activation.get() < 0) return std::nullopt;
#endif
    const auto &session = activeSession();
    if (!session) return std::nullopt;
#ifdef AIRM_DEVICE_ONE_SHOT_LIVE
    if (session->claimed) return std::nullopt;
#endif
#ifdef AIRM_DEVICE_DEFERRED_LIVE
    if (!session->activation) {
        const auto expected = "airm-bridge-live-activation-v1\npid " + QByteArray::number(getpid())
            + "\nexpires_ms " + QByteArray::number(session->expires) + '\n';
        if (!privateFile(activation, session->filesystem, false)
            || !sameNamedFile(directory, activationName, activation)
            || readBounded(activation, 160) != expected) return std::nullopt;
        session->activation.emplace(std::move(activation));
    }
#endif
    return session->credentials;
}

bool deviceLiveActive()
{
    const std::lock_guard<std::mutex> guard(sessionLock);
#if defined(AIRM_DEVICE_ONE_SHOT_LIVE)
    const auto &session = activeSession();
    return session && session->activation && session->claimed;
#elif defined(AIRM_DEVICE_DEFERRED_LIVE)
    const auto &session = activeSession();
    return session && session->activation;
#else
    return activeSession() != nullptr;
#endif
}
#ifdef AIRM_DEVICE_ONE_SHOT_LIVE
bool claimDeviceLiveTrialRequest()
{
    const std::lock_guard<std::mutex> guard(sessionLock);
    const auto &session = activeSession();
    if (!session || !session->activation || session->claimed) return false;
    session->claimed = true;
    return true;
}
#endif
#elif defined(AIRM_DEVICE_FIXTURE)
std::optional<StagingFixture> deviceFixture()
{
    const std::lock_guard<std::mutex> guard(sessionLock);
    if (const auto &session = activeSession()) return session->fixture;
    return std::nullopt;
}

bool deviceFixtureActive()
{
    const std::lock_guard<std::mutex> guard(sessionLock);
    return activeSession() != nullptr;
}
#else
void recordDeviceObservation(const char *path)
{
    const std::lock_guard<std::mutex> guard(sessionLock);
    auto &session = activeSession();
    if (!session) return;
    const auto now = bootMs();
    if (now == 0 || now >= session->expires || session->count >= maximumEvents) {
        session.reset();
        return;
    }
    const auto record = "boot_ms=" + QByteArray::number(now) + " path=" + path + '\n';
    if (write(session->payload.get(), record.constData(), size_t(record.size())) == record.size()) {
        ++session->count;
    } else {
        session.reset();
    }
}
#endif

}
