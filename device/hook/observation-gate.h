#pragma once

#if defined(AIRM_DEVICE_DEFERRED_LIVE) && !defined(AIRM_DEVICE_LIVE)
#error "Deferred activation requires the live device profile"
#endif
#if defined(AIRM_DEVICE_ONE_SHOT_LIVE) && !defined(AIRM_DEVICE_DEFERRED_LIVE)
#error "The one-shot trial requires deferred activation"
#endif

#if defined(AIRM_DEVICE_LIVE)
#include "routing.h"
#elif defined(AIRM_DEVICE_FIXTURE)
#include "staging-fixture.h"
#endif

namespace airm_bridge {

#if defined(AIRM_DEVICE_LIVE)
std::optional<LiveDevice> deviceLiveCredentials();
bool deviceLiveActive();
#ifdef AIRM_DEVICE_ONE_SHOT_LIVE
bool claimDeviceLiveTrialRequest();
#endif
#elif defined(AIRM_DEVICE_FIXTURE)
std::optional<StagingFixture> deviceFixture();
bool deviceFixtureActive();
#else
// Receives the static labels returned by compatibilityPath.
void recordDeviceObservation(const char *path);
#endif

}
