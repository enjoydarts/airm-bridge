#include "routing.h"

#include <QRegularExpression>
#include <QSslConfiguration>
#include <QSslKey>
#include <QSslSocket>
#include <QUrlQuery>

namespace airm_bridge {

std::optional<QNetworkRequest> makeLabRequest(
    const QByteArray &method, const QNetworkRequest &source, const QUrl &loopbackOrigin,
    const QByteArray &fixtureToken)
{
    const auto url = source.url();
    if (method != "GET" || !url.isValid() || url.scheme() != "https"
        || (url.authority() != "qing.cleargrass.com" && url.authority() != "qing.cleargrass.com:443")
        || url.hasFragment()) {
        return std::nullopt;
    }

    const auto path = url.path(QUrl::FullyEncoded);
    QStringList keys;
    if (path == "/daily/searchCity") {
        keys = QStringList{"name"};
    } else if (path == "/daily/weatherNow") {
        keys = QStringList{"city_id"};
    } else if (path == "/daily/hourlyForecasts" || path == "/daily/dailyForecasts") {
        keys = QStringList{"city_id", "metric"};
    } else if (path != "/daily/locate") {
        return std::nullopt;
    }

    if (!loopbackOrigin.isValid() || loopbackOrigin.scheme() != "https"
        || loopbackOrigin.host() != "127.0.0.1" || loopbackOrigin.port() <= 0
        || loopbackOrigin.authority() != "127.0.0.1:" + QString::number(loopbackOrigin.port())
        || (loopbackOrigin.path() != "" && loopbackOrigin.path() != "/")
        || loopbackOrigin.hasQuery() || loopbackOrigin.hasFragment()) {
        return std::nullopt;
    }

    static const QRegularExpression hex256(QStringLiteral("\\A[a-f0-9]{64}\\z"));
    if (!hex256.match(QString::fromLatin1(fixtureToken)).hasMatch()) return std::nullopt;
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
        } else if (key == "metric") {
            if (value != "weather" && value != "aqi_us") return std::nullopt;
        } else {
            static const QRegularExpression forbidden(QStringLiteral("[\\p{Cc}\\x{FFFD}]"));
            value = value.trimmed();
            if (value.isEmpty() || value.size() > 128 || forbidden.match(value).hasMatch()) {
                return std::nullopt;
            }
        }
        query.append(key.toLatin1() + '=' + QUrl::toPercentEncoding(value));
    }

    QUrl destination(loopbackOrigin);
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
