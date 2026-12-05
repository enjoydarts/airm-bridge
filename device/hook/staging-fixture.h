#pragma once

#include <QByteArray>
#include <QString>
#include <QUrl>
#include <optional>

namespace airm_bridge {

struct StagingFixture {
    QUrl origin;
    QByteArray token;
};

bool stagingFixtureOrigin(const QString &origin);
bool fixtureTokenValid(const QByteArray &token);
std::optional<StagingFixture> parseStagingFixtureCredential(const QByteArray &payload);
QByteArray readStagingFixtureToken(const QString &origin);

}
