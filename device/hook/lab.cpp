#include "routing.h"

#include <QCoreApplication>
#include <QEventLoop>
#include <QNetworkAccessManager>
#include <QNetworkProxy>
#include <QNetworkReply>
#include <QSslConfiguration>
#include <QSslKey>
#include <QTimer>
#include <algorithm>
#include <cstdio>

extern "C" void airm_bridge_lab_client_v1() {}

namespace {

bool require(bool result, const char *message)
{
    if (!result) std::fprintf(stderr, "%s\n", message);
    return result;
}

const QByteArray token(64, 'a');

QNetworkRequest sample(const QUrl &url)
{
    QNetworkRequest request(url);
    request.setRawHeader("Authorization", "Bearer mock-source-authorization");
    request.setRawHeader("app-sign", "mock-source-sign");
    request.setRawHeader("Cookie", "mock=source");
    request.setRawHeader("X-Device-Id", "mock-source-device");
    return request;
}

bool routingChecks(const QUrl &origin)
{
    static const char *accepted[] = {
        "https://qing.cleargrass.com/daily/locate",
        "https://qing.cleargrass.com/daily/searchCity?name=%E6%A9%8B%E9%8E%AE",
        "https://qing.cleargrass.com:443/daily/searchCity?name=New+Town%2B",
        "https://qing.cleargrass.com/daily/weatherNow?city_id=abc_123",
        "https://qing.cleargrass.com/daily/hourlyForecasts?metric=weather&city_id=abc_123",
        "https://qing.cleargrass.com/daily/dailyForecasts?city_id=abc_123&metric=aqi_us",
    };
    for (const auto url : accepted) {
        const QUrl sourceUrl(QString::fromLatin1(url), QUrl::StrictMode);
        const auto source = sample(sourceUrl);
        const auto request = airm_bridge::makeLabRequest("GET", source, origin, token);
        if (!require(request.has_value(), url)) return false;
        if (!require(request->url().host() == origin.host() && request->url().path() == sourceUrl.path()
                && request->rawHeaderList() == QList<QByteArray>{"Authorization"}
                && request->sslConfiguration().peerVerifyMode() == QSslSocket::VerifyPeer
                && request->sslConfiguration().localCertificateChain().isEmpty()
                && request->sslConfiguration().privateKey().isNull()
                && source.url() == sourceUrl && source.hasRawHeader("app-sign"),
                "The fresh request must isolate transport and credentials")) return false;
    }
    static const char *rejected[] = {
        "http://qing.cleargrass.com/daily/locate",
        "https://qing.cleargrass.com.example/daily/locate",
        "https://qing.cleargrass.com:444/daily/locate",
        "https://user@qing.cleargrass.com/daily/locate",
        "https://qing.cleargrass.com/daily/locate#fragment",
        "https://qing.cleargrass.com/daily/locate/",
        "https://qing.cleargrass.com/daily%2Flocate",
        "https://qing.cleargrass.com/daily/now",
        "https://qing.cleargrass.com/device/data",
        "https://qing.cleargrass.com/firmware/update",
        "https://qing.cleargrass.com/daily/locate?token=synthetic",
        "https://qing.cleargrass.com/daily/weatherNow?city_id=test&city_id=other",
        "https://qing.cleargrass.com/daily/hourlyForecasts?city_id=test&metric=aqi",
        "https://qing.cleargrass.com/daily/searchCity?name=%00",
        "https://qing.cleargrass.com/daily/searchCity?name=%FF",
    };
    for (const auto url : rejected) {
        const auto source = sample(QUrl(QString::fromLatin1(url), QUrl::StrictMode));
        if (!require(!airm_bridge::makeLabRequest("GET", source, origin, token), url)) return false;
    }
    const auto source = sample(QUrl(QStringLiteral("https://qing.cleargrass.com/daily/locate")));
    const auto encodedName = airm_bridge::makeLabRequest("GET", sample(QUrl(accepted[2])), origin, token);
    return require(encodedName && encodedName->url().query(QUrl::FullyEncoded) == "name=New%20Town%2B"
        && !airm_bridge::makeLabRequest("POST", source, origin, token)
        && !airm_bridge::makeLabRequest("GET", source, QUrl("https://example.test:444"), token)
        && !airm_bridge::makeLabRequest("GET", source, QUrl("http://127.0.0.1:444"), token)
        && !airm_bridge::makeLabRequest("GET", source, origin, "invalid"),
        "Method, origin, fixture credential or query encoding check failed");
}

}

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    const auto args = app.arguments();
    if (!require(args.size() == 4, "Usage: airm-lab LOOPBACK_HTTPS CA_PEM success|tls-CASE|redirect|passthrough"))
        return 1;
    const QUrl origin(args.at(1), QUrl::StrictMode);
    const auto ca = QSslCertificate::fromPath(args.at(2));
    if (!require(ca.size() == 1 && QSslSocket::supportsSsl(), "Lab CA or TLS backend unavailable"))
        return 1;
    auto config = QSslConfiguration::defaultConfiguration();
    config.setCaCertificates(ca);
    QSslConfiguration::setDefaultConfiguration(config);
    if (!routingChecks(origin)) return 1;

    const auto expected = args.at(3);
    auto source = sample(QUrl(QStringLiteral("https://qing.cleargrass.com/daily/locate")));
    if (expected == "passthrough") {
        QUrl direct(origin);
        direct.setPath("/outside-allowlist");
        source.setUrl(direct);
    }
    const auto routed = airm_bridge::makeLabRequest("GET", source, origin, token);
    if (!require(routed.has_value() == (expected != "passthrough"), "Unexpected routing decision"))
        return 1;

    QNetworkAccessManager manager;
    manager.setProxy(QNetworkProxy::NoProxy);
    QEventLoop loop;
    const auto reply = manager.get(routed.value_or(source));
    QList<QSslError> tlsErrors;
    QObject::connect(reply, &QNetworkReply::sslErrors, &loop, [&](const QList<QSslError> &errors) {
        tlsErrors.append(errors);
    });
    QObject::connect(reply, &QNetworkReply::finished, &loop, &QEventLoop::quit);
    if (!reply->isFinished()) {
        QTimer::singleShot(5000, &loop, &QEventLoop::quit);
        loop.exec();
    }
    if (!require(reply->isFinished(), "Lab request timed out")) return 1;

    const auto status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    if (expected.startsWith("tls-")) {
        const auto required = expected == "tls-wrong-host" ? QSslError::HostNameMismatch
            : expected == "tls-expired" ? QSslError::CertificateExpired
            : QSslError::SelfSignedCertificate;
        return require(std::any_of(tlsErrors.cbegin(), tlsErrors.cend(),
                           [required](const QSslError &error) { return error.error() == required; }) && status == 0
                           && reply->error() == QNetworkReply::SslHandshakeFailedError,
                       "Qt must reject this TLS certificate for the expected reason") ? 0 : 1;
    }
    if (expected == "redirect")
        return require(status == 302 && reply->url() == routed->url()
                       && reply->attribute(QNetworkRequest::RedirectionTargetAttribute).isValid(),
                       "Qt must leave this redirect unfollowed") ? 0 : 1;
    return require((expected == "success" || expected == "passthrough")
                   && status == 200 && tlsErrors.isEmpty() && reply->error() == QNetworkReply::NoError
                   && reply->readAll() == "fixture-ok\n",
                   "Unexpected response or credential forwarding") ? 0 : 1;
}
