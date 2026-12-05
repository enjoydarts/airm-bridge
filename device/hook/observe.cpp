#include "compatibility-path.h"

#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <cstdio>
#include <cstdlib>
#include <dlfcn.h>

QNetworkReply *QNetworkAccessManager::get(const QNetworkRequest &request)
{
    using OriginalGet = QNetworkReply *(*)(QNetworkAccessManager *, const QNetworkRequest &);
    static const auto original = reinterpret_cast<OriginalGet>(
        dlvsym(RTLD_NEXT, "_ZN21QNetworkAccessManager3getERK15QNetworkRequest", "Qt_5"));
    if (!original) std::abort();

    // The lab executable opts in through this marker.
    static const bool optedIn = dlsym(RTLD_DEFAULT, "airm_bridge_lab_client_v1") != nullptr;
    if (optedIn) {
        if (const auto path = airm_bridge::compatibilityPath(request.url())) {
            std::fprintf(stderr, "airm-bridge: observed Qt GET %s\n", path);
        }
    }
    return original(this, request);
}
