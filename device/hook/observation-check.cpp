#include <QNetworkAccessManager>
#include <QNetworkReply>
#include <QNetworkRequest>
#include <QScopedPointer>
#include <QSslConfiguration>
#include <cstdio>

namespace {

class ObservedReply final : public QNetworkReply {
public:
    ObservedReply(QNetworkAccessManager::Operation operation, const QNetworkRequest &request,
                  QObject *parent)
        : QNetworkReply(parent)
    {
        setOperation(operation);
        setRequest(request);
        setUrl(request.url());
        setFinished(true);
    }

    void abort() override {}

protected:
    qint64 readData(char *, qint64) override { return -1; }
};

class CapturingManager final : public QNetworkAccessManager {
public:
    int calls = 0;

protected:
    QNetworkReply *createRequest(Operation operation, const QNetworkRequest &request,
                                 QIODevice *) override
    {
        ++calls;
        return new ObservedReply(operation, request, this);
    }
};

}

bool checkPathObservation()
{
    using Manager = QNetworkAccessManager;
    const struct {
        Manager::Operation method;
        const char *url;
    } inputs[] = {
        {Manager::GetOperation, "https://qing.cleargrass.com/daily/locate"},
        {Manager::GetOperation, "https://qing.cleargrass.com:443/daily/searchCity?name=synthetic-hidden"},
        {Manager::GetOperation, "https://qing.cleargrass.com/daily/weatherNow?city_id=synthetic-hidden"},
        {Manager::GetOperation, "https://qing.cleargrass.com/daily/hourlyForecasts?metric=synthetic-hidden"},
        {Manager::GetOperation, "https://qing.cleargrass.com/daily/dailyForecasts?token=synthetic-hidden"},
        {Manager::GetOperation, "https://qing.cleargrass.com/daily/locate/"},
        {Manager::GetOperation, "https://qing.cleargrass.com/daily%2Flocate"},
        {Manager::GetOperation, "https://qing.cleargrass.com/daily/locate#extra"},
        {Manager::GetOperation, "https://qing.cleargrass.com:444/daily/locate"},
        {Manager::GetOperation, "https://qing.cleargrass.com.example/daily/locate"},
        {Manager::GetOperation, "https://synthetic-user:synthetic-password@qing.cleargrass.com/daily/locate"},
        {Manager::GetOperation, "https://@qing.cleargrass.com/daily/locate"},
        {Manager::GetOperation, "http://qing.cleargrass.com/daily/locate"},
        {Manager::PostOperation, "https://qing.cleargrass.com/daily/locate"},
        {Manager::HeadOperation, "https://qing.cleargrass.com/daily/locate"},
    };

    CapturingManager manager;
    int expectedCalls = 0;
    for (const auto &test : inputs) {
        QNetworkRequest request(QUrl(QString::fromLatin1(test.url), QUrl::StrictMode));
        request.setRawHeader("Authorization", "Bearer synthetic-secret");
        request.setRawHeader("Cookie", "session=synthetic-cookie");
        request.setAttribute(QNetworkRequest::RedirectPolicyAttribute,
                             QNetworkRequest::ManualRedirectPolicy);
        QScopedPointer<QNetworkReply> reply;
        switch (test.method) {
        case Manager::GetOperation: reply.reset(manager.get(request)); break;
        case Manager::PostOperation: reply.reset(manager.post(request, QByteArray{})); break;
        case Manager::HeadOperation: reply.reset(manager.head(request)); break;
        default: return false;
        }
        if (!reply || reply->request() != request || reply->operation() != test.method
            || reply->request().sslConfiguration() != request.sslConfiguration()
            || manager.calls != ++expectedCalls) {
            std::fputs("Observation changed request delegation\n", stderr);
            return false;
        }
    }
    std::puts("15 requests delegated unchanged");
    return true;
}
#include <QCoreApplication>

#ifdef AIRM_OBSERVATION_STANDALONE
int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    if (!checkPathObservation()) return 1;
    if (app.arguments().value(1) == "--check-observation-environment") {
        if (qgetenv("LD_PRELOAD") != qgetenv("AIRM_LAB_EXPECT_PRELOAD")) {
            std::fputs("Unexpected inherited preload value\n", stderr);
            return 1;
        }
    }
    if (app.arguments().value(1) == "--check-observation-revocation") {
        for (;;) {
            std::fflush(stdout);
            const auto command = std::getchar();
            if (command == EOF) break;
            if (command != '\n' || !checkPathObservation()) return 1;
        }
    }
    return 0;
}
#endif
