#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <cstdio>
#include <cstdlib>
#include <dlfcn.h>

QNetworkReply *QNetworkAccessManager::get(const QNetworkRequest &request)
{
    using OriginalGet = QNetworkReply *(*)(QNetworkAccessManager *, const QNetworkRequest &);
    static const auto original = reinterpret_cast<OriginalGet>(
        dlvsym(RTLD_NEXT, "_ZN21QNetworkAccessManager3getERK15QNetworkRequest", "Qt_5"));
    if (!original) std::abort();

    // The lab executable exports this marker. Observation never inspects the request.
    static const bool optedIn = dlsym(RTLD_DEFAULT, "airm_bridge_lab_client_v1") != nullptr;
    if (optedIn) std::fputs("airm-bridge: observed Qt GET\n", stderr);
    return original(this, request);
}
