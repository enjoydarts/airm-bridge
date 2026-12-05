CXXFLAGS += -std=c++17 -O2 -Wall -Wextra -Werror -fPIC
QT_CFLAGS := $(shell pkg-config --cflags Qt5Network)
QT_LIBS := $(shell pkg-config --libs Qt5Network)

.PHONY: all observe-device
export AIRM_DEVICE_STOCK_SHA256
all: airm-lab airm-unmarked airm-staging-tls libairm-observe.so libairm-fixture-route.so

airm-lab: lab.cpp observation-check.cpp routing.cpp routing.h compatibility-path.cpp compatibility-path.h staging-fixture.cpp staging-fixture.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -Wl,--export-dynamic $(filter %.cpp,$^) -o $@ $(QT_LIBS) -ldl

airm-unmarked: observation-check.cpp
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -DAIRM_OBSERVATION_STANDALONE $< -o $@ $(QT_LIBS)

airm-staging-tls: staging-tls.cpp staging-fixture.cpp staging-fixture.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) $(filter %.cpp,$^) -o $@ $(QT_LIBS)

libairm-observe.so: observe.cpp observe.map compatibility-path.cpp compatibility-path.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -shared -Wl,-z,defs -Wl,--version-script=observe.map $(filter %.cpp,$^) -o $@ $(QT_LIBS) -ldl

observe-device: observe.cpp observation-gate.cpp observation-gate.h observe.map compatibility-path.cpp compatibility-path.h
	@case "$$AIRM_DEVICE_STOCK_SHA256" in ''|*[!0-9a-f]*) printf '%s\n' 'Supply the approved lowercase stock SHA-256' >&2; exit 1;; esac; \
	 test "$${#AIRM_DEVICE_STOCK_SHA256}" -eq 64 || { printf '%s\n' 'Supply all 64 SHA-256 characters' >&2; exit 1; }; \
	 umask 077; output=../../build-output/device-observer; mkdir -p "$$output" || exit 1; \
	 temp=$$(mktemp "$$output/.observer.XXXXXX") || exit 1; trap 'rm -f "$$temp"' 0; \
	 $(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -shared -pthread -Wl,-z,defs -Wl,--version-script=observe.map \
	   -DAIRM_DEVICE_OBSERVATION "-DAIRM_DEVICE_STOCK_SHA256=\"$$AIRM_DEVICE_STOCK_SHA256\"" $(filter %.cpp,$^) -o "$$temp" $(QT_LIBS) -ldl && \
	 chmod 0600 "$$temp" && mv -f "$$temp" "$$output/libairm-device-observe.so"

libairm-fixture-route.so: fixture-route.cpp fixture-route.map routing.cpp routing.h compatibility-path.cpp compatibility-path.h staging-fixture.cpp staging-fixture.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -shared -Wl,-z,defs -Wl,--version-script=fixture-route.map $(filter %.cpp,$^) -o $@ $(QT_LIBS) -ldl
