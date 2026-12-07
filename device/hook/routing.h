#pragma once

#include <QByteArray>
#include <QNetworkRequest>
#include <QString>
#include <QUrl>
#include <optional>

namespace airm_bridge {

struct StagingFixture;

struct LiveDevice {
    QUrl origin;
    QByteArray token;
};

struct LiveWeatherRequest {
    QNetworkRequest request;
    QString sourceCity;
};

std::optional<QNetworkRequest> makeLabRequest(
    const QByteArray &method, const QNetworkRequest &source, const QUrl &loopbackOrigin,
    const QByteArray &fixtureToken);

std::optional<QNetworkRequest> makeStagingFixtureRequest(
    const QNetworkRequest &source, const StagingFixture &staging);

std::optional<QNetworkRequest> makeStagingCurrentWeatherRequest(
    const QByteArray &method, const QNetworkRequest &source, const StagingFixture &staging);

std::optional<LiveDevice> parseLiveDeviceCredential(const QByteArray &payload);
std::optional<LiveWeatherRequest> makeLiveWeatherRequest(const QNetworkRequest &source, const LiveDevice &device);

}
