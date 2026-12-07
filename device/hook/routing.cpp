#include "routing.h"
#include "compatibility-path.h"
#include "staging-fixture.h"

#include <QRegularExpression>
#include <QSslConfiguration>
#include <QSslKey>
#include <QSslSocket>
#include <QUrlQuery>

namespace airm_bridge {
namespace {

struct CompatibilityQuery {
    QList<QByteArray> fields;
    QString sourceCity;
};

std::optional<CompatibilityQuery> compatibilityQuery(
    const QUrl &url, const QString &path, const QString &replacementCity, bool syntheticSearch)
{
    QStringList keys;
    if (path == "/daily/searchCity") {
        keys = QStringList{"name"};
    } else if (path == "/daily/weatherNow") {
        keys = QStringList{"city_id"};
    } else if (path == "/daily/hourlyForecasts" || path == "/daily/dailyForecasts") {
        keys = QStringList{"city_id", "metric"};
    }

    const QUrlQuery sourceQuery(url);
    const auto items = sourceQuery.queryItems(QUrl::FullyEncoded);
    if (items.size() != keys.size()) return std::nullopt;

    CompatibilityQuery query;
    for (const auto &key : keys) {
        const auto values = sourceQuery.allQueryItemValues(key, QUrl::FullyEncoded);
        if (values.size() != 1) return std::nullopt;
        auto encoded = values.first().toLatin1();
        encoded.replace('+', ' ');
        auto value = QUrl::fromPercentEncoding(encoded);
        if (key == "city_id") {
            static const QRegularExpression cityId(QStringLiteral("\\A[A-Za-z0-9_-]{1,128}\\z"));
            if (!cityId.match(value).hasMatch()) return std::nullopt;
            query.sourceCity = value;
            if (!replacementCity.isEmpty()) value = replacementCity;
        } else if (key == "metric") {
            if (value != "weather" && value != "aqi_us") return std::nullopt;
        } else {
            static const QRegularExpression forbidden(QStringLiteral("[\\p{Cc}\\x{FFFD}]"));
            value = value.trimmed();
            if (value.isEmpty() || value.size() > 128 || forbidden.match(value).hasMatch()) {
                return std::nullopt;
            }
            if (syntheticSearch) value = QStringLiteral("Riverton");
        }
        query.fields.append(key.toLatin1() + '=' + QUrl::toPercentEncoding(value));
    }
    return query;
}

QNetworkRequest isolatedRequest(const QUrl &origin, const QString &path,
                                const QList<QByteArray> &query, const QByteArray &token)
{
    QUrl destination(origin);
    destination.setPath(path);
    if (!query.isEmpty()) {
        QByteArray encodedQuery = query.first();
        for (auto item = query.cbegin() + 1; item != query.cend(); ++item) encodedQuery += '&' + *item;
        destination.setQuery(QString::fromLatin1(encodedQuery), QUrl::StrictMode);
    }

    QNetworkRequest request(destination);
    request.setRawHeader("Authorization", "Bearer " + token);
    request.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);
    request.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
    request.setAttribute(QNetworkRequest::AuthenticationReuseAttribute, QNetworkRequest::Manual);
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);

    auto tls = QSslConfiguration::defaultConfiguration();
    tls.setPeerVerifyMode(QSslSocket::VerifyPeer);
    tls.setProtocol(QSsl::TlsV1_2OrLater);
    tls.setLocalCertificateChain({});
    tls.setPrivateKey(QSslKey());
    request.setSslConfiguration(tls);
    return request;
}

std::optional<QNetworkRequest> fixtureRequest(
    const QNetworkRequest &source, const QUrl &origin, const QByteArray &fixtureToken, bool staging)
{
    const auto url = source.url();
    const auto allowedPath = compatibilityPath(url);
    if (!allowedPath || !fixtureTokenValid(fixtureToken)) return std::nullopt;
    const auto path = QLatin1String(allowedPath);
    const auto query = compatibilityQuery(url, path, staging ? QStringLiteral("test_bridgeville") : QString{}, staging);
    if (!query) return std::nullopt;
    return isolatedRequest(origin, path, query->fields, fixtureToken);
}

bool liveDeviceOrigin(const QString &origin)
{
    static const QRegularExpression staging(QStringLiteral(
        "\\Ahttps://airm-bridge-device-staging\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.workers\\.dev\\z"));
    return origin == QStringLiteral("https://api.airm-bridge.com") || staging.match(origin).hasMatch();
}

}

std::optional<QNetworkRequest> makeLabRequest(
    const QByteArray &method, const QNetworkRequest &source, const QUrl &loopbackOrigin,
    const QByteArray &fixtureToken)
{
    if (method != "GET" || !loopbackOrigin.isValid() || loopbackOrigin.scheme() != "https"
        || loopbackOrigin.host() != "127.0.0.1" || loopbackOrigin.port() <= 0
        || loopbackOrigin.authority() != "127.0.0.1:" + QString::number(loopbackOrigin.port())
        || (loopbackOrigin.path() != "" && loopbackOrigin.path() != "/")
        || loopbackOrigin.hasQuery() || loopbackOrigin.hasFragment()) {
        return std::nullopt;
    }
    return fixtureRequest(source, loopbackOrigin, fixtureToken, false);
}

std::optional<QNetworkRequest> makeStagingFixtureRequest(
    const QNetworkRequest &source, const StagingFixture &staging)
{
    if (!staging.origin.isValid() || !stagingFixtureOrigin(staging.origin.toString(QUrl::FullyEncoded))) {
        return std::nullopt;
    }
    return fixtureRequest(source, staging.origin, staging.token, true);
}

std::optional<QNetworkRequest> makeStagingCurrentWeatherRequest(
    const QByteArray &method, const QNetworkRequest &source, const StagingFixture &staging)
{
    if (method != "GET" || QLatin1String(compatibilityPath(source.url())) != "/daily/weatherNow") {
        return std::nullopt;
    }
    return makeStagingFixtureRequest(source, staging);
}

std::optional<LiveDevice> parseLiveDeviceCredential(const QByteArray &payload)
{
    if (payload.size() > 256) return std::nullopt;
    const auto lines = payload.split('\n');
    if (lines.size() != 3 || !lines.last().isEmpty() || !fixtureTokenValid(lines.at(1))) return std::nullopt;
    const auto origin = QString::fromLatin1(lines.first());
    if (!liveDeviceOrigin(origin)) return std::nullopt;
    return LiveDevice{QUrl(origin, QUrl::StrictMode), lines.at(1)};
}

std::optional<LiveWeatherRequest> makeLiveWeatherRequest(const QNetworkRequest &source, const LiveDevice &device)
{
    const auto url = source.url();
    const auto allowedPath = compatibilityPath(url);
    if (!allowedPath || !device.origin.isValid() || !liveDeviceOrigin(device.origin.toString(QUrl::FullyEncoded)) ||
            !fixtureTokenValid(device.token)) return std::nullopt;
    const QString path = QLatin1String(allowedPath);
    if (path != "/daily/weatherNow" && path != "/daily/hourlyForecasts" && path != "/daily/dailyForecasts") {
        return std::nullopt;
    }
    const auto query = compatibilityQuery(url, path, QStringLiteral("current"), false);
    if (!query) return std::nullopt;
    return LiveWeatherRequest{isolatedRequest(device.origin, path, query->fields, device.token), query->sourceCity};
}

}
