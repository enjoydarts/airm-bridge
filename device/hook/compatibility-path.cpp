#include "compatibility-path.h"

namespace airm_bridge {

const char *compatibilityPath(const QUrl &url)
{
    if (!url.isValid() || url.hasFragment()) return nullptr;

    static const QUrl source(QStringLiteral("https://qing.cleargrass.com"));
    static const QUrl explicitPort(QStringLiteral("https://qing.cleargrass.com:443"));
    const auto origin = url.adjusted(QUrl::RemovePath | QUrl::RemoveQuery);
    if (origin != source && origin != explicitPort) return nullptr;

    static constexpr const char *paths[] = {
        "/daily/locate", "/daily/searchCity", "/daily/weatherNow",
        "/daily/hourlyForecasts", "/daily/dailyForecasts",
    };
    const auto path = url.path(QUrl::FullyEncoded);
    for (const auto candidate : paths) {
        if (path == QLatin1String(candidate)) return candidate;
    }
    return nullptr;
}

}
