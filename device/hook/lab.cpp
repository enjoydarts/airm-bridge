#include "routing.h"

#include <QCoreApplication>
#include <QDir>
#include <QEventLoop>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QNetworkAccessManager>
#include <QNetworkProxy>
#include <QNetworkReply>
#include <QPointer>
#include <QSslConfiguration>
#include <QSslKey>
#include <QTimer>
#include <algorithm>
#include <cstdio>
#include <vector>

extern "C" void airm_bridge_lab_client_v1() {}
bool checkPathObservation();

namespace {

bool require(bool result, const char *message)
{
    if (!result) std::fprintf(stderr, "%s\n", message);
    return result;
}

bool waitForReply(QNetworkReply *reply)
{
    if (reply->isFinished()) return true;
    QEventLoop loop;
    QObject::connect(reply, &QNetworkReply::finished, &loop, &QEventLoop::quit);
    QTimer::singleShot(5000, &loop, &QEventLoop::quit);
    loop.exec();
    return reply->isFinished();
}

const QByteArray token(64, 'a');
const QUrl *fixtureOrigin = nullptr;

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

QJsonDocument readFixture(const QDir &directory, const char *name)
{
    QFile file(directory.filePath(QString::fromLatin1(name)));
    if (!file.open(QIODevice::ReadOnly)) return {};
    return QJsonDocument::fromJson(file.readAll());
}

bool verifyFixtures(const QUrl &origin, const QDir &directory, bool isolated)
{
    const auto location = readFixture(directory, "locate.json");
    const auto search = readFixture(directory, "search-city.json");
    const auto cityId = location.object().value("data").toObject().value("city_id").toString();
    const auto searchCities = search.object().value("data").toObject().value("device").toArray();
    if (!require(searchCities.size() == 1, "The integration search fixture must contain one city"))
        return false;
    const auto searchName = searchCities.at(0).toObject().value("name_en").toString();
    if (!require(!cityId.isEmpty() && !searchName.isEmpty(), "Missing fixture city ID or search name"))
        return false;

    const auto city = "city_id=" + QUrl::toPercentEncoding(cityId);
    const auto name = "name=" + QUrl::toPercentEncoding(searchName);
    const struct {
        const char *file;
        const char *path;
        QByteArray query;
    } cases[] = {
        {"locate.json", "/daily/locate", {}},
        {"search-city.json", "/daily/searchCity", name},
        {"weather-now.json", "/daily/weatherNow", city},
        {"hourly-weather.json", "/daily/hourlyForecasts", city + "&metric=weather"},
        {"daily-weather.json", "/daily/dailyForecasts", city + "&metric=weather"},
        {"hourly-aqi-us.json", "/daily/hourlyForecasts", city + "&metric=aqi_us"},
        {"daily-aqi-us.json", "/daily/dailyForecasts", city + "&metric=aqi_us"},
    };

    QNetworkAccessManager manager;
    manager.setProxy(QNetworkProxy::NoProxy);
    struct PendingFixture {
        const char *file;
        QJsonDocument expected;
        QNetworkReply *reply;
    };
    std::vector<PendingFixture> pending;
    for (const auto &test : cases) {
        const auto expected = readFixture(directory, test.file);
        QUrl source("https://qing.cleargrass.com");
        source.setPath(QString::fromLatin1(test.path));
        if (!test.query.isEmpty()) source.setQuery(QString::fromLatin1(test.query), QUrl::StrictMode);
        const auto routed = airm_bridge::makeLabRequest("GET", sample(source), origin, token);
        if (!require(expected.isObject() && routed.has_value(), test.file)) return false;

        pending.push_back({test.file, expected, manager.get(isolated ? sample(source) : *routed)});
    }

    for (const auto &test : pending) {
        auto *reply = test.reply;
        const auto finished = waitForReply(reply);
        const auto status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
        const auto body = reply->readAll();
        const bool received = finished && reply->error() == QNetworkReply::NoError && status == 200
            && reply->rawHeader("Content-Type") == "application/json; charset=utf-8"
            && reply->rawHeader("Cache-Control") == "no-store"
            && QJsonDocument::fromJson(body) == test.expected;
        if (!received) {
            std::fprintf(stderr, "%s: finished=%d error=%d status=%d body_bytes=%d\n",
                         test.file, finished, int(reply->error()), status, int(body.size()));
            return false;
        }
    }
    std::puts("7 fixture responses matched");
    return true;
}

bool checkIsolatedReply(const QUrl &origin, const QString &scenario)
{
    QUrl url(QStringLiteral("https://qing.cleargrass.com/daily/locate"));
    if (scenario == "passthrough") {
        url = origin;
        url.setPath(QStringLiteral("/outside-allowlist"));
    }
    QNetworkAccessManager manager;
    manager.setProxy(QNetworkProxy::NoProxy);
    manager.setAutoDeleteReplies(scenario == "auto-delete");
    if (scenario == "caller-proxy") {
        manager.setProxy(QNetworkProxy(QNetworkProxy::HttpProxy, QStringLiteral("127.0.0.1"), 1));
    }

    int completions = 0;
    int exposedSslErrors = 0;
    QNetworkReply *completedReply = nullptr;
    QObject::connect(&manager, &QNetworkAccessManager::finished, &manager, [&](QNetworkReply *reply) {
        ++completions;
        completedReply = reply;
    });
    QObject::connect(&manager, &QNetworkAccessManager::sslErrors, &manager, [&] { ++exposedSslErrors; });

    QPointer<QNetworkReply> reply(manager.get(sample(url)));
    if (!require(reply && !reply->isFinished() && reply->manager() == &manager
            && reply->request().url() == url && reply->url() == url,
            "The application must receive a pending reply owned by its own manager")) return false;
    if (scenario == "abort") {
        reply->abort();
        reply->abort();
    }
    if (scenario == "auto-delete") {
        if (!require(waitForReply(reply.data()), "The automatic-delete reply did not complete")) return false;
        QCoreApplication::sendPostedEvents(nullptr, QEvent::MetaCall);
        QCoreApplication::sendPostedEvents(nullptr, QEvent::DeferredDelete);
        return require(!reply && completions == 1, "The application manager must auto-delete its completed reply");
    }
    if (!require(waitForReply(reply.data()) && completions == 1 && completedReply == reply.data()
            && exposedSslErrors == 0,
            "Expected one application completion without an exposed transport SSL signal")) return false;

    const auto body = reply->readAll();
    const auto status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    if (scenario == "success" || scenario == "caller-proxy") {
        return require(status == 200 && reply->error() == QNetworkReply::NoError
                && reply->attribute(QNetworkRequest::ConnectionEncryptedAttribute).toBool()
                && reply->rawHeader("Content-Type") == "application/json; charset=utf-8"
                && reply->rawHeader("Cache-Control") == "no-store" && !reply->hasRawHeader("Set-Cookie")
                && QJsonDocument::fromJson(body).object().value("code").toInt(-1) == 0,
                "The application must receive the verified fixture and fresh response metadata");
    }
    if (scenario == "passthrough") {
        return require(status == 200 && body == "fixture-ok\n", "An unrelated request must use the ordinary path");
    }

    auto expectedError = QNetworkReply::ProtocolFailure;
    if (scenario.startsWith("tls-")) expectedError = QNetworkReply::SslHandshakeFailedError;
    if (scenario == "abort") expectedError = QNetworkReply::OperationCanceledError;
    if (scenario == "timeout") expectedError = QNetworkReply::TimeoutError;
    return require(reply->error() == expectedError && status == 0 && body.isEmpty()
            && !reply->attribute(QNetworkRequest::RedirectionTargetAttribute).isValid(),
            "A failed fixture request must expose a bounded Qt error and no transport data");
}

}

extern "C" const QUrl *airm_bridge_lab_fixture_origin_v1()
{
    return fixtureOrigin;
}

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    const auto args = app.arguments();
    if (args.size() == 2 && args.at(1) == "--observe-paths") return checkPathObservation() ? 0 : 1;
    const auto expected = args.value(3);
    const bool isolated = expected.startsWith("isolated-") || expected == "fixture-suite-isolated";
    const bool isFixtureSuite = expected == "fixture-suite" || expected == "fixture-suite-isolated";
    if (!require(args.size() == (isFixtureSuite ? 5 : 4),
                 "Usage: airm-lab LOOPBACK_HTTPS CA_PEM success|tls-CASE|redirect|passthrough|fixture-suite [FIXTURES]"))
        return 1;
    const QUrl origin(args.at(1), QUrl::StrictMode);
    const auto ca = QSslCertificate::fromPath(args.at(2));
    if (!require(ca.size() == 1 && QSslSocket::supportsSsl(), "Lab CA or TLS backend unavailable"))
        return 1;
    auto config = QSslConfiguration::defaultConfiguration();
    config.setCaCertificates(ca);
    QSslConfiguration::setDefaultConfiguration(config);
    if (!routingChecks(origin)) return 1;

    if (isolated) fixtureOrigin = &origin;
    if (isFixtureSuite) return verifyFixtures(origin, QDir(args.at(4)), isolated) ? 0 : 1;
    if (isolated) return checkIsolatedReply(origin, expected.mid(9)) ? 0 : 1;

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
    const auto reply = manager.get(routed.value_or(source));
    QList<QSslError> tlsErrors;
    QObject::connect(reply, &QNetworkReply::sslErrors, &app, [&](const QList<QSslError> &errors) {
        tlsErrors.append(errors);
    });
    if (!require(waitForReply(reply), "Lab request timed out")) return 1;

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
