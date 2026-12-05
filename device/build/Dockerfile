FROM ubuntu:18.04@sha256:f97a5103cca28097326814718e711c9c41b54853c26959d73495e40b1dd608f2 AS qt

RUN test "$(dpkg --print-architecture)" = arm64 \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      binutils build-essential ca-certificates curl libssl-dev openssl \
      perl pkg-config python3 xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.27"

WORKDIR /tmp/qt
RUN curl --fail --location --retry 3 --proto '=https' \
      https://download.qt.io/archive/qt/5.14/5.14.2/submodules/qtbase-everywhere-src-5.14.2.tar.xz \
      --output qtbase.tar.xz \
    && echo '48b9e79220941665a9dd827548c6428f7aa3052ccba8f4f7e039a94aa1d2b28a  qtbase.tar.xz' | sha256sum -c - \
    && tar xf qtbase.tar.xz --strip-components=1 \
    && rm qtbase.tar.xz

ARG BUILD_JOBS=4
RUN ./configure -prefix /opt/qt-5.14.2 -opensource -confirm-license \
      -release -shared -no-gui -no-widgets -no-dbus -no-icu -no-glib \
      -openssl-linked -nomake examples -nomake tests \
    && make -j"$BUILD_JOBS" \
    && make install \
    && /opt/qt-5.14.2/bin/qmake -query QT_VERSION | grep -Fx 5.14.2

FROM qt AS lab
ENV PKG_CONFIG_PATH=/opt/qt-5.14.2/lib/pkgconfig \
    LD_LIBRARY_PATH=/opt/qt-5.14.2/lib
WORKDIR /lab
COPY device/hook/ ./
COPY device/scripts/ ./scripts/
RUN make -j"$BUILD_JOBS"
CMD ["/bin/sh", "-ec", "printf '%s\\n' '127.0.0.1 qing.cleargrass.com airm-bridge-fixtures-staging.fixture.workers.dev' >> /etc/hosts && python3 scripts/verify-abi.py airm-lab libairm-observe.so libairm-fixture-route.so airm-staging-tls && python3 scripts/test-loader-bindings.py && python3 scripts/test-lab.py && python3 scripts/test-device-observation.py && python3 scripts/test-lab.py --device-display"]

FROM node:24-bookworm@sha256:ea359ad08a3cc17632a4d77b1b77a48f20650100a131464395a4a2c5be04a300 AS fixture-integration
WORKDIR /worker
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/providers/package.json packages/providers/package.json
RUN npm ci --no-audit --no-fund
COPY apps/api/worker.ts apps/api/runtime.mjs apps/api/display-fixtures.ts apps/api/staging-fixtures.ts apps/api/
COPY deployment/staging-fixtures.ts deployment/
COPY packages/ packages/
COPY fixtures/synthetic/ fixtures/synthetic/
COPY tests/qt-worker.mjs tests/qt-worker.mjs
RUN npm run build

COPY --from=lab /lab/airm-lab /lab/libairm-observe.so /lab/libairm-fixture-route.so /opt/airm-qt/
COPY --from=lab /opt/qt-5.14.2/lib/libQt5Core.so.5.14.2 /opt/airm-qt/libQt5Core.so.5
COPY --from=lab /opt/qt-5.14.2/lib/libQt5Network.so.5.14.2 /opt/airm-qt/libQt5Network.so.5
COPY --from=lab /usr/lib/aarch64-linux-gnu/libssl.so.1.1 /usr/lib/aarch64-linux-gnu/libcrypto.so.1.1 /opt/airm-qt/
ENV LD_LIBRARY_PATH=/opt/airm-qt
CMD ["/bin/sh", "-ec", "printf '%s\\n' '127.0.0.1 airm-bridge-fixtures-staging.fixture.workers.dev' >> /etc/hosts && exec setpriv --reuid=node --regid=node --clear-groups --no-new-privs node tests/qt-worker.mjs /opt/airm-qt/airm-lab /opt/airm-qt/libairm-observe.so /opt/airm-qt/libairm-fixture-route.so"]

FROM lab AS default
