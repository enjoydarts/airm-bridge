CFLAGS += -std=c11 -O2 -Wall -Wextra -Werror

.PHONY: all check
all: one-shot-fixture fixture-app

one-shot-fixture: launcher.c fixture-library.o fixture-bundle/manifest
	$(CC) $(CPPFLAGS) $(CFLAGS) -DFIXTURE_RELEASE_PIN=\"$$(sha256sum < fixture-bundle/manifest | cut -d ' ' -f 1)\" $(LDFLAGS) launcher.c fixture-library.o -o $@

fixture-app: fixture-app.c fixture-library.o
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $^ -ldl -o $@

fixture-bundle/libairm-observe.so: fixture-dso.c
	mkdir -p fixture-bundle
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) -fPIC -shared $< -o $@

fixture-library.o: fixture-bundle/libairm-observe.so
	$(CC) -r -nostdlib -Wl,-z,noexecstack -Wl,--format=binary $< -o $@

fixture-bundle/manifest: fixture-app fixture-bundle/libairm-observe.so
	{ printf '%s\n' airm-bridge-release-v1 'model CGS2' 'firmware 4.5.6_0175'; \
	  printf 'stock-sha256 %s\n' "$$(sha256sum < fixture-app | cut -d ' ' -f 1)"; \
	  printf 'artifact %s libairm-observe.so\n' "$$(sha256sum < fixture-bundle/libairm-observe.so | cut -d ' ' -f 1)"; \
	} > $@

check: all fixture-bundle/manifest
	python3 check.py
