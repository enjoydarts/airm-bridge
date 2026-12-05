CXXFLAGS += -std=c++17 -O2 -Wall -Wextra -Werror -fPIC
QT_CFLAGS := $(shell pkg-config --cflags Qt5Network)
QT_LIBS := $(shell pkg-config --libs Qt5Network)

.PHONY: all
all: airm-lab libairm-observe.so

airm-lab: lab.cpp routing.cpp routing.h
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -Wl,--export-dynamic lab.cpp routing.cpp -o $@ $(QT_LIBS)

libairm-observe.so: observe.cpp observe.map
	$(CXX) $(CPPFLAGS) $(QT_CFLAGS) $(CXXFLAGS) $(LDFLAGS) -shared -Wl,-z,defs -Wl,--version-script=observe.map observe.cpp -o $@ $(QT_LIBS) -ldl
