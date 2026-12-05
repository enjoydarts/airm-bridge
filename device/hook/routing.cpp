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

std::optional<QNetworkRequest> fixtureRequest(
    const QNetworkRequest &source, const QUrl &origin, const QByteArray &fixtureToken, bool staging)
{
    const auto url = source.url();
    const auto allowedPath = compatibilityPath(url);
    if (!allowedPath || !fixtureTokenValid(fixtureToken)) return std::nullopt;

    const auto path = QLatin1String(allowedPath);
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

    QList<QByteArray> query;
    for (const auto &key : keys) {
        const auto values = sourceQuery.allQueryItemValues(key, QUrl::FullyEncoded);
        if (values.size() != 1) return std::nullopt;
        auto encoded = values.first().toLatin1();
        encoded.replace('+', ' ');
        auto value = QUrl::fromPercentEncoding(encoded);
        if (key == "city_id") {
            static const QRegularExpression cityId(QStringLiteral("\\A[A-Za-z0-9_-]{1,128}\\z"));
            if (!cityId.match(value).hasMatch()) return std::nullopt;
            if (staging) value = QStringLiteral("test_bridgeville");
        } else if (key == "metric") {
            if (value != "weather" && value != "aqi_us") return std::nullopt;
        } else {
            static const QRegularExpression forbidden(QStringLiteral("[\\p{Cc}\\x{FFFD}]"));
            value = value.trimmed();
            if (value.isEmpty() || value.size() > 128 || forbidden.match(value).hasMatch()) {
                return std::nullopt;
            }
            if (staging) value = QStringLiteral("Riverton");
        }
        query.append(key.toLatin1() + '=' + QUrl::toPercentEncoding(value));
    }

    QUrl destination(origin);
    destination.setPath(path);
    if (!query.isEmpty()) {
        QByteArray encodedQuery = query.takeFirst();
        for (const auto &item : query) encodedQuery += '&' + item;
        destination.setQuery(QString::fromLatin1(encodedQuery), QUrl::StrictMode);
    }

    QNetworkRequest request(destination);
    request.setRawHeader("Authorization", "Bearer " + fixtureToken);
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

}
