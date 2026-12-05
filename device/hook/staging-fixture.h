#pragma once

#include <QByteArray>
#include <QString>
#include <QUrl>

namespace airm_bridge {

struct StagingFixture {
    QUrl origin;
    QByteArray token;
};

bool stagingFixtureOrigin(const QString &origin);
bool fixtureTokenValid(const QByteArray &token);
QByteArray readStagingFixtureToken(const QString &origin);

}
