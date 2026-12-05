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

QByteArray readStagingFixtureToken(const QString &origin)
{
    if (isatty(STDIN_FILENO)) return {};
    std::array<char, 256> input{};
    const auto size = std::fread(input.data(), 1, input.size(), stdin);
    if (std::ferror(stdin) || size == input.size()) return {};
    const QByteArray payload(input.data(), static_cast<int>(size));
    const QByteArray prefix = origin.toLatin1() + '\n';
    if (!payload.startsWith(prefix) || payload.size() != prefix.size() + 65 || !payload.endsWith('\n')) return {};
    const auto token = payload.mid(prefix.size(), 64);
    return fixtureTokenValid(token) ? token : QByteArray();
}

}
