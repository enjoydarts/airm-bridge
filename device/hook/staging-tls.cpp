#include <QCoreApplication>
#include <QEventLoop>
#include <QJsonDocument>
#include <QJsonObject>
#include <QNetworkAccessManager>
#include <QNetworkProxy>
#include <QNetworkReply>
#include <QRegularExpression>
#include <QSslConfiguration>
#include <QSslKey>
#include <QSslSocket>
#include <QTimer>
#include <array>
#include <cstdio>
#include <unistd.h>

namespace {

constexpr int deadlineMs = 8000;
constexpr int maxBody = 1024;

QByteArray readFixtureCredential(const QString &origin)
{
    if (isatty(STDIN_FILENO)) return {};
    std::array<char, 256> input{};
    const auto size = std::fread(input.data(), 1, input.size(), stdin);
    if (std::ferror(stdin) || size == input.size()) return {};
    const QByteArray payload(input.data(), static_cast<int>(size));
    const QByteArray prefix = origin.toLatin1() + '\n';
    if (!payload.startsWith(prefix) || payload.size() != prefix.size() + 65 || !payload.endsWith('\n')) return {};
    const auto token = payload.mid(prefix.size(), 64);
    static const QRegularExpression tokenPattern(QStringLiteral("\\A[a-f0-9]{64}\\z"));
    return tokenPattern.match(QString::fromLatin1(token)).hasMatch() ? token : QByteArray();
}

int report(bool success, const char *security, const char *category, int status = 0)
{
    std::printf("result=%s security=%s category=%s status=%d\n",
                success ? "ok" : "error", security, category, status);
    return success ? 0 : 1;
}

}

int main(int argc, char **argv)
{
    qInstallMessageHandler([](QtMsgType, const QMessageLogContext &, const QString &) {});
    const bool fixture = argc == 3 && QByteArray(argv[1]) == "--fixture";
    const auto role = fixture ? QStringLiteral("fixtures") : QStringLiteral("device");
    const QRegularExpression stagingOrigin(QStringLiteral(
        "\\Ahttps://airm-bridge-%1-staging\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.workers\\.dev\\z").arg(role));
    const int originIndex = fixture ? 2 : 1;
    const QString origin = argc == originIndex + 1 ? QString::fromLatin1(argv[originIndex]) : QString();
    if (!stagingOrigin.match(origin).hasMatch())
        return report(false, "not_attempted", "invalid_origin");

    const auto fixtureToken = fixture ? readFixtureCredential(origin) : QByteArray();
    if (fixture && fixtureToken.isEmpty()) return report(false, "not_attempted", "invalid_fixture_credential");

    QCoreApplication app(argc, argv);
    if (!QSslSocket::supportsSsl()) return report(false, "not_attempted", "tls_unavailable");

    const QUrl url(origin + QStringLiteral("/daily/locate"), QUrl::StrictMode);
    QNetworkRequest request(url);
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    request.setAttribute(QNetworkRequest::AuthenticationReuseAttribute, QNetworkRequest::Manual);
    request.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);
    request.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);
    if (fixture) request.setRawHeader("Authorization", "Bearer " + fixtureToken);

    auto tls = QSslConfiguration::defaultConfiguration();
    tls.setPeerVerifyMode(QSslSocket::VerifyPeer);
    tls.setProtocol(QSsl::TlsV1_2OrLater);
    tls.setLocalCertificateChain({});
    tls.setPrivateKey(QSslKey());
    request.setSslConfiguration(tls);

    QNetworkAccessManager manager;
    manager.setProxy(QNetworkProxy::NoProxy);
    QEventLoop loop;
    QTimer deadline;
    deadline.setSingleShot(true);
    deadline.setTimerType(Qt::PreciseTimer);
    bool timedOut = false;
    bool handshakeComplete = false;
    bool tlsError = false;
    bool oversized = false;

    auto *reply = manager.get(request);
    reply->setReadBufferSize(maxBody + 1);
    QObject::connect(reply, &QNetworkReply::encrypted, &loop, [&] { handshakeComplete = true; });
    QObject::connect(reply, &QNetworkReply::sslErrors, &loop, [&] {
        tlsError = true;
        reply->abort();
    });
    QObject::connect(reply, &QIODevice::readyRead, &loop, [&] {
        if (reply->bytesAvailable() > maxBody) {
            oversized = true;
            reply->abort();
        }
    });
    QObject::connect(reply, &QNetworkReply::finished, &loop, &QEventLoop::quit);
    QObject::connect(&deadline, &QTimer::timeout, &loop, [&] {
        timedOut = true;
        reply->abort();
        loop.quit();
    });
    deadline.start(deadlineMs);
    if (!reply->isFinished()) loop.exec();
    deadline.stop();

    const auto status = reply->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt();
    const auto security = handshakeComplete ? "verified" : "unverified";
    if (tlsError || reply->error() == QNetworkReply::SslHandshakeFailedError)
        return report(false, "failed", "tls_failure", status);
    if (timedOut) return report(false, security, "timeout", status);
    if (!handshakeComplete || status == 0) return report(false, security, "transport_error", status);
    if (reply->url() != url || (status >= 300 && status < 400)
        || reply->attribute(QNetworkRequest::RedirectionTargetAttribute).isValid())
        return report(false, security, "redirect", status);
    if (status != (fixture ? 200 : 503)) return report(false, security, "unexpected_status", status);

    const auto error = reply->error();
    const auto content = QJsonDocument::fromJson(reply->read(maxBody + 1)).object();
    if (fixture) {
        if (oversized || error != QNetworkReply::NoError
            || reply->rawHeader("Content-Type") != "application/json; charset=utf-8"
            || reply->rawHeader("Cache-Control") != "no-store"
            || content.value("code").toInt(-1) != 0
            || content.value("data").toObject().value("city_id").toString() != "test_bridgeville")
            return report(false, security, "unexpected_response", status);
        return report(true, security, "fixture", status);
    }

    const QJsonObject disabled{{"code", 1006}, {"desc", "Live device API is disabled"}};
    if (oversized || (error != QNetworkReply::ServiceUnavailableError && error != QNetworkReply::NoError)
        || content != disabled)
        return report(false, security, "unexpected_response", status);
    return report(true, security, "disabled", status);
}
