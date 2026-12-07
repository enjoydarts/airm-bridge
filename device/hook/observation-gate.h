#pragma once

#if defined(AIRM_DEVICE_LIVE)
#include "routing.h"
#elif defined(AIRM_DEVICE_FIXTURE)
#include "staging-fixture.h"
#endif

namespace airm_bridge {

#if defined(AIRM_DEVICE_LIVE)
std::optional<LiveDevice> deviceLiveCredentials();
bool deviceLiveActive();
#elif defined(AIRM_DEVICE_FIXTURE)
std::optional<StagingFixture> deviceFixture();
bool deviceFixtureActive();
#else
// Receives the static labels returned by compatibilityPath.
void recordDeviceObservation(const char *path);
#endif

}
