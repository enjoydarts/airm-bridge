CXXFLAGS += -std=c++17 -O2 -Wall -Wextra -Werror -fPIC
QT_CFLAGS := $(shell pkg-config --cflags Qt5Network)
QT_LIBS := $(shell pkg-config --libs Qt5Network)

.PHONY: all
all: airm-lab airm-unmarked airm-staging-tls libairm-observe.so libairm-fixture-route.so

airm-lab: lab.cpp observation-check.cpp routing.cpp routing.h compatibility-path.cpp compatibility-path.h staging-fixture.cpp staging-fixture.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -Wl,--export-dynamic $(filter %.cpp,$^) -o $@ $(QT_LIBS) -ldl

airm-unmarked: observation-check.cpp
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -DAIRM_OBSERVATION_STANDALONE $< -o $@ $(QT_LIBS)

airm-staging-tls: staging-tls.cpp staging-fixture.cpp staging-fixture.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) $(filter %.cpp,$^) -o $@ $(QT_LIBS)

libairm-observe.so: observe.cpp observe.map compatibility-path.cpp compatibility-path.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -shared -Wl,-z,defs -Wl,--version-script=observe.map $(filter %.cpp,$^) -o $@ $(QT_LIBS) -ldl

libairm-fixture-route.so: fixture-route.cpp fixture-route.map routing.cpp routing.h compatibility-path.cpp compatibility-path.h staging-fixture.cpp staging-fixture.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -shared -Wl,-z,defs -Wl,--version-script=fixture-route.map $(filter %.cpp,$^) -o $@ $(QT_LIBS) -ldl
