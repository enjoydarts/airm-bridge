#pragma once

#include <QNetworkRequest>
#include <optional>

namespace airm_bridge {

std::optional<QNetworkRequest> makeLabRequest(
    const QByteArray &method, const QNetworkRequest &source, const QUrl &loopbackOrigin,
    const QByteArray &fixtureToken);

}
