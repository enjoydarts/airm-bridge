#include "continuous-lease.h"

#include <cassert>
#include <cstdio>
#include <limits>

using airm_bridge::ContinuousLease;
using airm_bridge::ContinuousLeaseScope;

int main()
{
    constexpr ContinuousLeaseScope owner{83, 7};
    ContinuousLease lease(owner, 1000, 28500);
    std::uint64_t lastRenewal = 0;
    for (std::uint64_t i = 1; i <= 9; ++i) {
        lastRenewal = 1000 + 20000 * i;
        assert(lease.active(lastRenewal));
        assert(!lease.renew(owner, lastRenewal, i, lastRenewal + 30001));
        assert(lease.renew(owner, lastRenewal, i, lastRenewal + 30000));
        assert(!lease.renew(owner, lastRenewal + 1, i, lastRenewal + 30001));
        assert(!lease.revoke(owner, lastRenewal + 1, i));
    }
    assert(lastRenewal - 1000 > 120000);
    assert(lease.active(lastRenewal + 29999));
    assert(!lease.active(lastRenewal + 30000));
    assert(!lease.renew(owner, lastRenewal + 30000, 10, lastRenewal + 60000));

    ContinuousLease scoped(owner, 1000, 28500);
    assert(!scoped.renew({84, 7}, 20000, 1, 50000));
    assert(!scoped.renew({83, 8}, 20000, 1, 50000));
    assert(!scoped.revoke({84, 7}, 20000, 1));
    assert(!scoped.revoke({83, 8}, 20000, 1));
    assert(!scoped.renew(owner, 20000, 0, 50000));
    assert(scoped.renew(owner, 20000, 1, 49999));
    assert(scoped.revoke(owner, 20000, 2));
    assert(!scoped.renew(owner, 20001, 3, 50001));

    ContinuousLease clock(owner, 1000, 28500);
    assert(clock.active(15000));
    assert(!clock.renew(owner, 14999, 1, 40000));
    assert(!clock.active(15000));

    const auto end = std::numeric_limits<std::uint64_t>::max();
    ContinuousLease nearOverflow(owner, end - 30000, end);
    assert(nearOverflow.active(end - 1));
    assert(!nearOverflow.renew(owner, end - 1, 1, 2));
    assert(!nearOverflow.active(end));
    ContinuousLease invalid(owner, 1000, 31001);
    assert(!invalid.active(1000));
    ContinuousLease missingClock(owner, 0, 1000);
    assert(!missingClock.active(1));
    std::puts("continuous_lease=verified renewed_through_ms=180000 max_tail_ms=30000 rollback_refused=1");
}
