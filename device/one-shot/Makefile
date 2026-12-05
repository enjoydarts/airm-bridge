CFLAGS += -std=c11 -O2 -Wall -Wextra -Werror

.PHONY: all check
all: one-shot-fixture fixture-app

one-shot-fixture: launcher.c
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $< -o $@

fixture-app: fixture-app.c
	$(CC) $(CPPFLAGS) $(CFLAGS) $(LDFLAGS) $< -o $@

check: all
	python3 check.py
