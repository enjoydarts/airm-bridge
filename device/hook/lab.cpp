#include "routing.h"
#include "staging-fixture.h"

#include <QCoreApplication>
#include <QDir>
#include <QEventLoop>
#include <QFile>
#include <QHostInfo>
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
#include <dlfcn.h>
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
std::optional<airm_bridge::StagingFixture> stagingFixture;

QNetworkRequest sample(const QUrl &url)
{
    QNetworkRequest request(url);
    request.setRawHeader("Authorization", "Bearer mock-source-authorization");
    request.setRawHeader("app-sign", "mock-source-sign");
    request.setRawHeader("Cookie", "mock=source");
    request.setRawHeader("X-Device-Id", "mock-source-device");
    return request;
}

bool currentWeatherStagingChecks()
{
    const QUrl origin(QStringLiteral("https://airm-bridge-fixtures-staging.fixture.workers.dev"));
    const airm_bridge::StagingFixture staging{origin, token};
    const auto source = sample(QUrl("https://qing.cleargrass.com:443/daily/weatherNow?city_id=mock-source-city"));
    const auto routed = airm_bridge::makeStagingCurrentWeatherRequest("GET", source, staging);
    if (!require(routed && routed->url().host() == origin.host() && routed->url().path() == "/daily/weatherNow"
            && routed->url().query(QUrl::FullyEncoded) == "city_id=test_bridgeville"
            && routed->rawHeaderList() == QList<QByteArray>{"Authorization"}
            && routed->rawHeader("Authorization") == "Bearer " + token
            && routed->sslConfiguration().peerVerifyMode() == QSslSocket::VerifyPeer,
            "The device display trial must send only the independent current-weather request")) return false;

    static const char *outsideTrial[] = {
        "https://qing.cleargrass.com/daily/locate",
        "https://qing.cleargrass.com/daily/searchCity?name=synthetic",
        "https://qing.cleargrass.com/daily/hourlyForecasts?city_id=synthetic&metric=weather",
        "https://qing.cleargrass.com/daily/dailyForecasts?city_id=synthetic&metric=weather",
        "https://qing.cleargrass.com/daily/weatherNow?city_id=synthetic&extra=value",
        "https://qing.cleargrass.com/daily/weatherNow?city_id=synthetic&city_id=second",
        "https://qing.cleargrass.com:444/daily/weatherNow?city_id=synthetic",
        "https://qing.cleargrass.com.example/daily/weatherNow?city_id=synthetic",
    };
    for (const auto url : outsideTrial) {
        if (!require(!airm_bridge::makeStagingCurrentWeatherRequest("GET", sample(QUrl(url)), staging),
                     "This request is outside the device display trial")) return false;
    }
    return require(!airm_bridge::makeStagingCurrentWeatherRequest("POST", source, staging),
                   "The device display trial requires GET");
}

bool liveWeatherRoutingChecks()
{
    const QByteArray liveToken(64, 'b');
    const QByteArray staging("https://airm-bridge-device-staging.fixture.workers.dev");
    const QByteArray production("https://api.airm-bridge.com");
    const QString sourceOrigin = QStringLiteral("https://qing.cleargrass.com");
    const auto stagingDevice = airm_bridge::parseLiveDeviceCredential(staging + '\n' + liveToken + '\n');
    const auto productionDevice = airm_bridge::parseLiveDeviceCredential(production + '\n' + liveToken + '\n');
    if (!require(stagingDevice && productionDevice && stagingDevice->origin == QUrl(QString::fromLatin1(staging))
                 && productionDevice->origin == QUrl(QString::fromLatin1(production)),
                 "Both exact hosted live origins must accept the independent credential"))
        return false;

    const struct {
        const char *path;
        const char *sourceQuery;
        const char *destinationQuery;
    } cases[] = {
        {"/daily/weatherNow", "city_id=mock-source-city", "city_id=current"},
        {"/daily/hourlyForecasts", "metric=weather&city_id=mock-source-city", "city_id=current&metric=weather"},
        {"/daily/dailyForecasts", "city_id=mock-source-city&metric=aqi_us", "city_id=current&metric=aqi_us"},
    };
    for (const auto &device : {*stagingDevice, *productionDevice}) {
        for (const auto &entry : cases) {
            const auto url = QUrl(sourceOrigin + QLatin1String(entry.path) + '?' + QLatin1String(entry.sourceQuery));
            const auto original = sample(url);
            const auto route = airm_bridge::makeLiveWeatherRequest(original, device);
            if (!require(route && route->sourceCity == "mock-source-city", "The source city must remain available locally"))
                return false;
            const auto &outbound = route->request;
            const auto ssl = outbound.sslConfiguration();
            if (!require(outbound.url().adjusted(QUrl::RemovePath | QUrl::RemoveQuery) == device.origin
                    && outbound.url().path() == entry.path
                    && outbound.url().query(QUrl::FullyEncoded) == entry.destinationQuery
                    && outbound.rawHeaderList() == QList<QByteArray>{"Authorization"}
                    && outbound.rawHeader("Authorization") == "Bearer " + liveToken
                    && ssl.peerVerifyMode() == QSslSocket::VerifyPeer && ssl.protocol() == QSsl::TlsV1_2OrLater
                    && ssl.localCertificateChain().isEmpty() && ssl.privateKey().isNull()
                    && outbound.attribute(QNetworkRequest::CookieLoadControlAttribute).toInt() == QNetworkRequest::Manual
                    && outbound.attribute(QNetworkRequest::CookieSaveControlAttribute).toInt() == QNetworkRequest::Manual
                    && outbound.attribute(QNetworkRequest::AuthenticationReuseAttribute).toInt() == QNetworkRequest::Manual
                    && outbound.attribute(QNetworkRequest::RedirectPolicyAttribute).toInt() == QNetworkRequest::ManualRedirectPolicy
                    && original.url() == url && original.rawHeader("Authorization") == "Bearer mock-source-authorization",
                    "The live request must send only the fixed city and independent credentials over verified TLS")) return false;
        }
    }

    for (const auto path : {"/daily/locate", "/daily/searchCity?name=synthetic", "/daily/now",
             "/daily/weatherNow?city_id=first&city_id=second", "/daily/weatherNow?city_id=invalid%20city",
             "/daily/weatherNow?city_id=valid&metric=weather", "/daily/hourlyForecasts?city_id=valid&metric=aqi",
             "/daily/dailyForecasts?city_id=valid"}) {
        if (!require(!airm_bridge::makeLiveWeatherRequest(sample(QUrl(sourceOrigin + QLatin1String(path))), *stagingDevice),
                     "Ineligible path or query must stay outside live routing")) return false;
    }
    const auto valid = sample(QUrl(sourceOrigin + QStringLiteral("/daily/weatherNow?city_id=valid")));
    return require(!airm_bridge::parseLiveDeviceCredential(production + "/\n" + liveToken + '\n')
        && !airm_bridge::parseLiveDeviceCredential(production + '\n' + liveToken)
        && !airm_bridge::parseLiveDeviceCredential(staging + '\n' + QByteArray(64, 'B') + '\n')
        && !airm_bridge::parseLiveDeviceCredential("https://airm-bridge-fixtures-staging.fixture.workers.dev\n" + liveToken + '\n')
        && !airm_bridge::makeLiveWeatherRequest(valid, {QUrl("https://api.airm-bridge.com.example"), liveToken})
        && !airm_bridge::makeLiveWeatherRequest(sample(QUrl("https://qing.cleargrass.com:444/daily/weatherNow?city_id=valid")), *stagingDevice),
        "Invalid live origins or credentials must be refused");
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
        "Method, origin, fixture credential or query encoding check failed") && currentWeatherStagingChecks();
}

QJsonDocument readFixture(const QDir &directory, const char *name)
{
    QFile file(directory.filePath(QString::fromLatin1(name)));
    if (!file.open(QIODevice::ReadOnly)) return {};
    return QJsonDocument::fromJson(file.readAll());
}

enum class FixtureDelivery { Direct, Isolated, Staging };

bool verifyFixtures(const QUrl &origin, const QDir &directory, FixtureDelivery delivery)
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

    const bool staging = delivery == FixtureDelivery::Staging;
    const auto city = "city_id=" + QUrl::toPercentEncoding(staging ? QStringLiteral("mock-source-city") : cityId);
    const auto name = "name=" + QUrl::toPercentEncoding(staging ? QStringLiteral("mock source search") : searchName);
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
    if (staging) {
        const auto invalid = manager.get(sample(QUrl(QStringLiteral(
            "https://qing.cleargrass.com/daily/locate?unexpected=mock-source-value"))));
        if (!require(waitForReply(invalid) && invalid->error() == QNetworkReply::ProtocolInvalidOperationError
                && !invalid->attribute(QNetworkRequest::HttpStatusCodeAttribute).isValid() && invalid->readAll().isEmpty(),
                "Unexpected fixture query must fail locally")) return false;
        delete invalid;
    }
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
        auto request = sample(source);
        if (delivery == FixtureDelivery::Direct) {
            const auto routed = airm_bridge::makeLabRequest("GET", request, origin, token);
            if (!require(routed.has_value(), test.file)) return false;
            request = *routed;
        }
        if (!require(expected.isObject(), test.file)) return false;
        pending.push_back({test.file, expected, manager.get(request)});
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

bool runStagingFixtures(const QStringList &args)
{
    if (!require(args.size() == 4 || args.size() == 5,
                 "Usage: airm-lab --staging-fixture-suite ORIGIN EXPECTED_FIXTURES [LOOPBACK_CA]")) return false;
    if (!require(dlsym(RTLD_DEFAULT, "airm_bridge_fixture_route_staging_v1") != nullptr,
                 "Staging fixture routing library is required")) return false;
    const auto originText = args.at(2);
    if (!require(airm_bridge::stagingFixtureOrigin(originText) && QSslSocket::supportsSsl(),
                 "Staging origin or TLS backend invalid")) return false;
    const auto credential = airm_bridge::readStagingFixtureToken(originText);
    if (!require(!credential.isEmpty(), "Staging fixture credential is invalid")) return false;
    const QUrl origin(originText, QUrl::StrictMode);

    if (args.size() == 5) {
        // The ephemeral lab CA is confined to the synthetic hostname on loopback.
        if (!require(origin.host() == "airm-bridge-fixtures-staging.fixture.workers.dev"
                && QHostInfo::fromName(origin.host()).addresses() == QList<QHostAddress>{QHostAddress::LocalHost},
                "A staging test CA requires the synthetic loopback hostname")) return false;
        const auto ca = QSslCertificate::fromPath(args.at(4));
        if (!require(ca.size() == 1, "Staging test CA is unavailable")) return false;
        auto config = QSslConfiguration::defaultConfiguration();
        config.setCaCertificates(ca);
        QSslConfiguration::setDefaultConfiguration(config);
    }

    stagingFixture.emplace(airm_bridge::StagingFixture{origin, credential});
    return verifyFixtures(origin, QDir(args.at(3)), FixtureDelivery::Staging);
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

bool checkDeviceDisplayReply(const QStringList &args)
{
    if (!require(args.size() == 5 && !qEnvironmentVariableIsSet("LD_PRELOAD"),
                 "The display preload must be cleared after launch")) return false;
    for (const auto host : {"qing.cleargrass.com", "airm-bridge-fixtures-staging.fixture.workers.dev"}) {
        if (!require(QHostInfo::fromName(QString::fromLatin1(host)).addresses()
                == QList<QHostAddress>{QHostAddress::LocalHost},
                "The display test requires both names on loopback")) return false;
    }
    const auto ca = QSslCertificate::fromPath(args.at(2));
    if (!require(ca.size() == 1 && QSslSocket::supportsSsl(), "Display test CA or TLS backend unavailable"))
        return false;
    auto config = QSslConfiguration::defaultConfiguration();
    config.setCaCertificates(ca);
    QSslConfiguration::setDefaultConfiguration(config);

    const auto expected = args.at(3);
    const auto route = args.at(4);
    QUrl source(QStringLiteral("https://qing.cleargrass.com/daily/") + route, QUrl::StrictMode);
    if (route == "weatherNow") source.setQuery("city_id=mock-source-city");
    QNetworkAccessManager manager;
    manager.setProxy(QNetworkProxy::NoProxy);
    QScopedPointer<QNetworkReply> reply(manager.get(sample(source)));
    if (!require(waitForReply(reply.data()) && reply->url() == source,
                 "The application reply must finish on the source URL")) return false;
    const auto body = reply->readAll();
    if (expected == "untrusted" || expected == "revoked" || expected == "invalid") {
        const auto error = expected == "untrusted" ? QNetworkReply::SslHandshakeFailedError
                         : expected == "revoked" ? QNetworkReply::OperationCanceledError
                                                 : QNetworkReply::ProtocolFailure;
        return require(reply->error() == error && body.isEmpty(),
                       "The failed display request must yield no response data");
    }
    return require(reply->error() == QNetworkReply::NoError
            && QJsonDocument::fromJson(body).object().value("data").toObject().value("source") == expected,
            "The application must receive the expected display response");
}

}

extern "C" const QUrl *airm_bridge_lab_fixture_origin_v1()
{
    return fixtureOrigin;
}

extern "C" const airm_bridge::StagingFixture *airm_bridge_lab_staging_fixture_v1()
{
    return stagingFixture ? &*stagingFixture : nullptr;
}

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    const auto args = app.arguments();
    if (args.size() == 2 && args.at(1) == "--observe-paths") return checkPathObservation() ? 0 : 1;
    if (args.value(1) == "--check-device-display-reply") return checkDeviceDisplayReply(args) ? 0 : 1;
    if (args.value(1) == "--staging-fixture-suite") return runStagingFixtures(args) ? 0 : 1;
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
    if (!routingChecks(origin) || !liveWeatherRoutingChecks()) return 1;

    if (isolated) fixtureOrigin = &origin;
    if (isFixtureSuite) {
        return verifyFixtures(origin, QDir(args.at(4)), isolated ? FixtureDelivery::Isolated : FixtureDelivery::Direct)
            ? 0 : 1;
    }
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
