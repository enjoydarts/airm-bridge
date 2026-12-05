#include "staging-fixture.h"

#include <QRegularExpression>
#include <array>
#include <cstdio>
#include <unistd.h>

namespace airm_bridge {

bool stagingFixtureOrigin(const QString &origin)
{
    static const QRegularExpression pattern(QStringLiteral(
        "\\Ahttps://airm-bridge-fixtures-staging\\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.workers\\.dev\\z"));
    return pattern.match(origin).hasMatch();
}

bool fixtureTokenValid(const QByteArray &token)
{
    static const QRegularExpression pattern(QStringLiteral("\\A[a-f0-9]{64}\\z"));
    return pattern.match(QString::fromLatin1(token)).hasMatch();
}

std::optional<StagingFixture> parseStagingFixtureCredential(const QByteArray &payload)
{
    const auto lines = payload.split('\n');
    if (lines.size() != 3 || !lines.last().isEmpty() || !fixtureTokenValid(lines.at(1))) {
        return std::nullopt;
    }
    const auto origin = QString::fromLatin1(lines.first());
    if (!stagingFixtureOrigin(origin)) return std::nullopt;
    return StagingFixture{QUrl(origin, QUrl::StrictMode), lines.at(1)};
}

QByteArray readStagingFixtureToken(const QString &origin)
{
    if (isatty(STDIN_FILENO)) return {};
    std::array<char, 256> input{};
    const auto size = std::fread(input.data(), 1, input.size(), stdin);
    if (std::ferror(stdin) || size == input.size()) return {};
    const QByteArray payload(input.data(), static_cast<int>(size));
    const auto fixture = parseStagingFixtureCredential(payload);
    if (!fixture || fixture->origin.toString(QUrl::FullyEncoded) != origin) return {};
    return fixture->token;
}

}
