#pragma once

#include <QNetworkRequest>
#include <optional>

namespace airm_bridge {

struct StagingFixture;

std::optional<QNetworkRequest> makeLabRequest(
    const QByteArray &method, const QNetworkRequest &source, const QUrl &loopbackOrigin,
    const QByteArray &fixtureToken);

std::optional<QNetworkRequest> makeStagingFixtureRequest(
    const QNetworkRequest &source, const StagingFixture &staging);

std::optional<QNetworkRequest> makeStagingCurrentWeatherRequest(
    const QByteArray &method, const QNetworkRequest &source, const StagingFixture &staging);

}
