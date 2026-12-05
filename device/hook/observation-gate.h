#pragma once

#ifdef AIRM_DEVICE_FIXTURE
#include "staging-fixture.h"
#endif

namespace airm_bridge {

#ifdef AIRM_DEVICE_FIXTURE
std::optional<StagingFixture> deviceFixture();
bool deviceFixtureActive();
#else
// Receives the static labels returned by compatibilityPath.
void recordDeviceObservation(const char *path);
#endif

}
