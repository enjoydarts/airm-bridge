#include "routing.h"
#include "compatibility-path.h"
#include "staging-fixture.h"
#if defined(AIRM_DEVICE_FIXTURE) || defined(AIRM_DEVICE_LIVE)
#include "observation-gate.h"
#include <exception>
#endif

#include <QJsonDocument>
#include <QJsonObject>
#include <QNetworkAccessManager>
#include <QNetworkProxy>
#include <QNetworkReply>
#include <QPointer>
#include <QTimer>
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <memory>
#include <utility>

namespace {

constexpr qint64 maxBody = 1024 * 1024;
constexpr int timeoutMs = 4000;

class FixtureReply final : public QNetworkReply {
public:
    FixtureReply(QNetworkAccessManager *owner, QNetworkRequest source, std::optional<QNetworkRequest> destination,
                 QString sourceCity = {})
        : QNetworkReply(owner), sourceCity_(std::move(sourceCity))
    {
        if (owner->autoDeleteReplies()
            && source.attribute(QNetworkRequest::AutoDeleteReplyOnFinishAttribute).isNull()) {
            source.setAttribute(QNetworkRequest::AutoDeleteReplyOnFinishAttribute, true);
        }
        setRequest(source);
        setUrl(source.url());
        setOperation(QNetworkAccessManager::GetOperation);
        open(QIODevice::ReadOnly | QIODevice::Unbuffered);
        QTimer::singleShot(0, this, [this, destination] {
            if (destination) start(*destination);
            else fail(ProtocolInvalidOperationError);
        });
        QTimer::singleShot(timeoutMs, this, [this] { fail(TimeoutError); });
    }

    ~FixtureReply() override
    {
        if (upstream_) disconnect(upstream_, nullptr, this, nullptr);
    }

    void abort() override { fail(OperationCanceledError); }

    qint64 bytesAvailable() const override
    {
        return (isFinished() ? body_.size() - offset_ : 0) + QNetworkReply::bytesAvailable();
    }

protected:
    qint64 readData(char *data, qint64 size) override
    {
        if (!isFinished() || size == 0) return 0;
        const auto count = std::min(size, body_.size() - offset_);
        if (count == 0) return -1;
        std::memcpy(data, body_.constData() + offset_, static_cast<std::size_t>(count));
        offset_ += count;
        return count;
    }

private:
    void start(const QNetworkRequest &request)
    {
        if (isFinished()) return;
#if defined(AIRM_DEVICE_LIVE)
        if (!airm_bridge::deviceLiveActive()) {
            fail(OperationCanceledError);
            return;
        }
#elif defined(AIRM_DEVICE_FIXTURE)
        if (!airm_bridge::deviceFixtureActive()) {
            fail(OperationCanceledError);
            return;
        }
#endif
        // Qt 5.14 deletes descendant replies recursively in the application manager.
        // Keep the private manager outside that QObject tree to avoid double deletion.
        transport_ = std::make_unique<QNetworkAccessManager>();
        transport_->setProxy(QNetworkProxy::NoProxy);
        upstream_ = transport_->get(request);
        upstream_->setReadBufferSize(64 * 1024);
        connect(upstream_, &QNetworkReply::encrypted, this, [this] { encrypted_ = true; });
        // Keep application slots off the private transport's signal stack.
        connect(upstream_, &QNetworkReply::sslErrors, this, [this] { fail(SslHandshakeFailedError); },
                Qt::QueuedConnection);
        connect(upstream_, &QNetworkReply::readyRead, this, [this] { collect(); }, Qt::QueuedConnection);
        connect(upstream_, &QNetworkReply::finished, this, [this] { complete(); }, Qt::QueuedConnection);
    }

    void collect()
    {
        if (isFinished()) return;
        const auto remaining = maxBody - body_.size();
        body_.append(upstream_->read(remaining + 1));
        if (body_.size() > maxBody) fail(ProtocolFailure);
    }

    void complete()
    {
        if (isFinished()) return;
#if defined(AIRM_DEVICE_LIVE)
        if (!airm_bridge::deviceLiveActive()) {
            fail(OperationCanceledError);
            return;
        }
#elif defined(AIRM_DEVICE_FIXTURE)
        if (!airm_bridge::deviceFixtureActive()) {
            fail(OperationCanceledError);
            return;
        }
#endif
        if (upstream_->error() == SslHandshakeFailedError) {
            fail(SslHandshakeFailedError);
            return;
        }
        if (!encrypted_ || upstream_->error() != NoError
            || upstream_->attribute(QNetworkRequest::HttpStatusCodeAttribute).toInt() != 200
            || upstream_->attribute(QNetworkRequest::RedirectionTargetAttribute).isValid()
            || upstream_->rawHeader("Content-Type") != "application/json; charset=utf-8"
            || upstream_->rawHeader("Cache-Control") != "no-store") {
            fail(ProtocolFailure);
            return;
        }

        QPointer<FixtureReply> self(this);
        collect();
        if (!self || isFinished()) return;
        const auto document = QJsonDocument::fromJson(body_).object();
        const auto path = url().path();
        const bool forecast = path == "/daily/hourlyForecasts" || path == "/daily/dailyForecasts";
        const auto data = document.value("data");
        if (document.value("code").toInt(-1) != 0 || !(forecast ? data.isArray() : data.isObject())) {
            fail(ProtocolFailure);
            return;
        }
#ifdef AIRM_DEVICE_LIVE
        if (!forecast && !restoreSourceCity(document)) {
            fail(ProtocolFailure);
            return;
        }
        if (!airm_bridge::deviceLiveActive()) {
            fail(OperationCanceledError);
            return;
        }
#endif
#ifdef AIRM_DEVICE_FIXTURE
        const auto weather = data.toObject().value("weather").toObject();
        if (data.toObject().value("city_id") != "test_bridgeville"
            || !weather.value("temperature").isDouble()
            || !weather.value("pub_time").isDouble()
            || weather.value("skycon").toString().isEmpty()) {
            fail(ProtocolFailure);
            return;
        }
        if (!airm_bridge::deviceFixtureActive()) {
            fail(OperationCanceledError);
            return;
        }
#endif

        setAttribute(QNetworkRequest::HttpStatusCodeAttribute, 200);
        setAttribute(QNetworkRequest::ConnectionEncryptedAttribute, true);
        setRawHeader("Content-Type", "application/json; charset=utf-8");
        setRawHeader("Cache-Control", "no-store");
        setHeader(QNetworkRequest::ContentLengthHeader, body_.size());
        setFinished(true);
        emit metaDataChanged();
        if (self && isOpen()) emit readyRead();
        if (self) emit finished();
    }

#ifdef AIRM_DEVICE_LIVE
    bool restoreSourceCity(QJsonObject document)
    {
        auto data = document.value("data").toObject();
        const auto weather = data.value("weather").toObject();
        const auto temperature = weather.value("temperature");
        const auto published = weather.value("pub_time");
        const auto sky = weather.value("skycon");
        if (sourceCity_.isEmpty() || data.value("city_id") != "current" || !data.value("city").isObject()
            || !(temperature.isDouble() || temperature.isNull()) || !(published.isDouble() || published.isNull())
            || !(sky.isString() || sky.isNull())) return false;

        data.insert(QStringLiteral("city_id"), sourceCity_);
        document.insert(QStringLiteral("data"), data);
        body_ = QJsonDocument(document).toJson(QJsonDocument::Compact);
        return body_.size() <= maxBody;
    }
#endif

    void fail(NetworkError code)
    {
        if (isFinished()) return;
        body_.clear();
        setFinished(true);
        setError(code, QStringLiteral("Independent fixture request failed"));
        if (upstream_ && !upstream_->isFinished()) upstream_->abort();
        QPointer<FixtureReply> self(this);
        emit error(code);
        if (self) emit finished();
    }

    std::unique_ptr<QNetworkAccessManager> transport_;
    QNetworkReply *upstream_ = nullptr;
    const QString sourceCity_;
    QByteArray body_;
    qint64 offset_ = 0;
    bool encrypted_ = false;
};

}

#if !defined(AIRM_DEVICE_FIXTURE) && !defined(AIRM_DEVICE_LIVE)
extern "C" void airm_bridge_fixture_route_staging_v1() {}
#endif

QNetworkReply *QNetworkAccessManager::createRequest(
    Operation operation, const QNetworkRequest &request, QIODevice *outgoingData)
{
    using Original = QNetworkReply *(*)(QNetworkAccessManager *, Operation, const QNetworkRequest &, QIODevice *);
    static const auto original = reinterpret_cast<Original>(dlvsym(RTLD_NEXT,
        "_ZN21QNetworkAccessManager13createRequestENS_9OperationERK15QNetworkRequestP9QIODevice", "Qt_5"));
    if (!original) std::abort();

#ifdef AIRM_DEVICE_FIXTURE
    if (operation == GetOperation && !outgoingData
        && QLatin1String(airm_bridge::compatibilityPath(request.url())) == "/daily/weatherNow") {
        try {
            if (const auto fixture = airm_bridge::deviceFixture()) {
                if (const auto routed = airm_bridge::makeStagingCurrentWeatherRequest("GET", request, *fixture)) {
                    return new FixtureReply(this, request, *routed);
                }
            }
        } catch (const std::exception &) {
            // If local trial setup fails, give Qt the original request.
        }
    }
#elif defined(AIRM_DEVICE_LIVE)
    const QLatin1String path(airm_bridge::compatibilityPath(request.url()));
#ifdef AIRM_DEVICE_ONE_SHOT_LIVE
    const bool eligiblePath = path == "/daily/weatherNow";
#else
    const bool eligiblePath = path == "/daily/weatherNow"
        || path == "/daily/hourlyForecasts" || path == "/daily/dailyForecasts";
#endif
    if (operation == GetOperation && !outgoingData && eligiblePath) {
        try {
            if (const auto credentials = airm_bridge::deviceLiveCredentials()) {
                if (const auto routed = airm_bridge::makeLiveWeatherRequest(request, *credentials)) {
#ifdef AIRM_DEVICE_ONE_SHOT_LIVE
                    if (!airm_bridge::claimDeviceLiveTrialRequest()) return original(this, operation, request, outgoingData);
#endif
                    return new FixtureReply(this, request, routed->request, routed->sourceCity);
                }
            }
        } catch (const std::exception &) {
            // If local setup fails, give Qt the original request.
        }
    }
#else
    using LabOrigin = const QUrl *(*)();
    static const auto labOrigin = reinterpret_cast<LabOrigin>(dlsym(RTLD_DEFAULT, "airm_bridge_lab_fixture_origin_v1"));
    using LabStaging = const airm_bridge::StagingFixture *(*)();
    static const auto labStaging = reinterpret_cast<LabStaging>(
        dlsym(RTLD_DEFAULT, "airm_bridge_lab_staging_fixture_v1"));
    if (operation == GetOperation && !outgoingData) {
        const auto staging = labStaging ? labStaging() : nullptr;
        if (staging && airm_bridge::compatibilityPath(request.url())) {
            return new FixtureReply(this, request, airm_bridge::makeStagingFixtureRequest(request, *staging));
        }
        if (const auto origin = labOrigin ? labOrigin() : nullptr) {
            static const QByteArray token(64, 'a');
            if (const auto routed = airm_bridge::makeLabRequest("GET", request, *origin, token)) {
                return new FixtureReply(this, request, *routed);
            }
        }
    }
#endif
    return original(this, operation, request, outgoingData);
}
