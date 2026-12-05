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
CMD ["/bin/sh", "-ec", "python3 scripts/verify-abi.py airm-lab libairm-observe.so && python3 scripts/test-lab.py"]
