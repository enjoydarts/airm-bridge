#ifndef AIRM_CONTINUOUS_LEASE_H
#define AIRM_CONTINUOUS_LEASE_H

#include <cstdint>

namespace airm_bridge {

struct ContinuousLeaseScope {
    std::uint64_t generation;
    std::uint64_t revision;
};

// Inputs are authenticated by the caller, including the original process
// generation and startup location revision. Use serially with CLOCK_BOOTTIME ms.
class ContinuousLease {
public:
    static constexpr std::uint64_t maximumWindowMs = 30000;

    ContinuousLease(ContinuousLeaseScope scope, std::uint64_t now, std::uint64_t deadline)
        : scope_(scope), lastNow_(now), deadline_(deadline),
          terminal_(!scope.generation || !scope.revision || !now || !bounded(now, deadline))
    {
    }

    bool active(std::uint64_t now)
    {
        if (now < lastNow_ || now >= deadline_) terminal_ = true;
        if (!terminal_) lastNow_ = now;
        return !terminal_;
    }

    bool renew(ContinuousLeaseScope scope, std::uint64_t now, std::uint64_t sequence, std::uint64_t deadline)
    {
        if (!active(now) || !matches(scope, sequence)
                || deadline <= deadline_ || !bounded(now, deadline)) return false;
        sequence_ = sequence;
        deadline_ = deadline;
        return true;
    }

    bool revoke(ContinuousLeaseScope scope, std::uint64_t now, std::uint64_t sequence)
    {
        if (!active(now) || !matches(scope, sequence)) return false;
        sequence_ = sequence;
        terminal_ = true;
        return true;
    }

private:
    static bool bounded(std::uint64_t now, std::uint64_t deadline)
    {
        return deadline > now && deadline - now <= maximumWindowMs;
    }

    bool matches(ContinuousLeaseScope scope, std::uint64_t sequence) const
    {
        return scope.generation == scope_.generation && scope.revision == scope_.revision
            && sequence > sequence_;
    }

    const ContinuousLeaseScope scope_;
    std::uint64_t lastNow_;
    std::uint64_t deadline_;
    std::uint64_t sequence_ = 0;
    bool terminal_;
};

} // namespace airm_bridge

#endif
