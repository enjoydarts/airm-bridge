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
#include <cstdio>

namespace {

constexpr int deadlineMs = 8000;
constexpr int maxBody = 1024;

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
    const QRegularExpression stagingOrigin(QStringLiteral(
        "\\Ahttps://airm-bridge-device-staging\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.workers\\.dev\\z"));
    const QString origin = argc == 2 ? QString::fromLatin1(argv[1]) : QString();
    if (!stagingOrigin.match(origin).hasMatch())
        return report(false, "not_attempted", "invalid_origin");

    QCoreApplication app(argc, argv);
    if (!QSslSocket::supportsSsl()) return report(false, "not_attempted", "tls_unavailable");

    const QUrl url(origin + QStringLiteral("/daily/locate"), QUrl::StrictMode);
    QNetworkRequest request(url);
    request.setAttribute(QNetworkRequest::RedirectPolicyAttribute, QNetworkRequest::ManualRedirectPolicy);
    request.setAttribute(QNetworkRequest::AuthenticationReuseAttribute, QNetworkRequest::Manual);
    request.setAttribute(QNetworkRequest::CookieLoadControlAttribute, QNetworkRequest::Manual);
    request.setAttribute(QNetworkRequest::CookieSaveControlAttribute, QNetworkRequest::Manual);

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
    if (status != 503) return report(false, security, "unexpected_status", status);

    const auto error = reply->error();
    const QJsonObject disabled{{"code", 1006}, {"desc", "Live device API is disabled"}};
    if (oversized || (error != QNetworkReply::ServiceUnavailableError && error != QNetworkReply::NoError)
        || QJsonDocument::fromJson(reply->read(maxBody + 1)).object() != disabled)
        return report(false, security, "unexpected_response", status);
    return report(true, security, "disabled", status);
}
