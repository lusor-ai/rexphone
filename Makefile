APP := build/RexPhone.app
ARCH := $(shell uname -m)
ifeq ($(origin APPDIR),undefined)
  override INSTALL_APPDIR := $(if $(value HOME),$(value HOME)/Applications,)
else
  override INSTALL_APPDIR := $(value APPDIR)
endif
ifeq ($(origin PREFIX),undefined)
  override INSTALL_PREFIX := $(if $(value HOME),$(value HOME)/.local,)
else
  override INSTALL_PREFIX := $(value PREFIX)
endif
export APP
export INSTALL_APPDIR
export INSTALL_PREFIX

.PHONY: build install uninstall clean
build: $(APP)

$(APP): Sources/RexPhone.swift Info.plist RexPhone.icns bin/rexphone bin/rexphone-pane lua/rexphone.lua bridge/phones.mjs bridge/stream.mjs bridge/device.mjs bridge/lusor.mjs bridge/server.mjs bridge/viewer.html skills/rexphone/SKILL.md README.md LICENSE
	mkdir -p $(APP)/Contents/MacOS $(APP)/Contents/Resources/bridge $(APP)/Contents/Resources/lua $(APP)/Contents/Resources/skills/rexphone
	swiftc -O -swift-version 5 -target $(ARCH)-apple-macos14 Sources/RexPhone.swift -o $(APP)/Contents/MacOS/RexPhone
	cp Info.plist $(APP)/Contents/Info.plist
	cp bin/rexphone bin/rexphone-pane $(APP)/Contents/Resources/
	chmod +x $(APP)/Contents/Resources/rexphone $(APP)/Contents/Resources/rexphone-pane
	cp bridge/phones.mjs bridge/stream.mjs bridge/device.mjs bridge/lusor.mjs bridge/server.mjs bridge/viewer.html $(APP)/Contents/Resources/bridge/
	cp lua/rexphone.lua $(APP)/Contents/Resources/lua/
	cp skills/rexphone/SKILL.md $(APP)/Contents/Resources/skills/rexphone/SKILL.md
	cp RexPhone.icns README.md LICENSE $(APP)/Contents/Resources/
	codesign --force --sign - $(APP)
	touch $(APP)

define STOP_MATCHING_APP
target_bin="$$abs_appdir/RexPhone.app/Contents/MacOS/RexPhone"; \
	real_bin="$$target_bin"; \
	if [ -d "$$abs_appdir" ]; then real_bin="$$(cd -P -- "$$abs_appdir" && pwd -P)/RexPhone.app/Contents/MacOS/RexPhone"; fi; \
	pids="$$(ps -x -U "$$(id -u)" -o pid=,comm= 2>/dev/null | TARGET_BIN="$$target_bin" REAL_BIN="$$real_bin" awk 'BEGIN { a = ENVIRON["TARGET_BIN"]; b = ENVIRON["REAL_BIN"]; } { p = $$1; sub(/^[[:space:]]*[0-9]+[[:space:]]+/, ""); if ($$0 == a || $$0 == b) print p; }' || true)"; \
	if [ -n "$$pids" ]; then kill $$pids 2>/dev/null || true; fi
endef

install: build
	@set -eu; \
	[ -n "$$INSTALL_APPDIR" ] || { echo "rexphone: APPDIR must not be empty" >&2; exit 1; }; \
	[ -n "$$INSTALL_PREFIX" ] || { echo "rexphone: PREFIX must not be empty" >&2; exit 1; }; \
	mkdir -p -- "$$INSTALL_APPDIR" "$$INSTALL_PREFIX/bin"; \
	case "$$INSTALL_APPDIR" in /*) abs_appdir="$$INSTALL_APPDIR" ;; *) abs_appdir="$$(cd -P -- "$$INSTALL_APPDIR" && pwd -P)" ;; esac; \
	case "$$INSTALL_PREFIX" in /*) abs_prefix="$$INSTALL_PREFIX" ;; *) abs_prefix="$$(cd -P -- "$$INSTALL_PREFIX" && pwd -P)" ;; esac; \
	$(STOP_MATCHING_APP); \
	rm -rf -- "$$abs_appdir/RexPhone.app"; \
	cp -R -- "$$APP" "$$abs_appdir/RexPhone.app"; \
	ln -sf -- "$$abs_appdir/RexPhone.app/Contents/Resources/rexphone" "$$abs_prefix/bin/rexphone"; \
	printf 'installed %s and %s\n' "$$abs_appdir/RexPhone.app" "$$abs_prefix/bin/rexphone"

uninstall:
	@set -eu; \
	[ -n "$$INSTALL_APPDIR" ] || { echo "rexphone: APPDIR must not be empty" >&2; exit 1; }; \
	[ -n "$$INSTALL_PREFIX" ] || { echo "rexphone: PREFIX must not be empty" >&2; exit 1; }; \
	case "$$INSTALL_APPDIR" in /*) abs_appdir="$$INSTALL_APPDIR" ;; *) if [ -d "$$INSTALL_APPDIR" ]; then abs_appdir="$$(cd -P -- "$$INSTALL_APPDIR" && pwd -P)"; else abs_appdir="$$INSTALL_APPDIR"; fi ;; esac; \
	case "$$INSTALL_PREFIX" in /*) abs_prefix="$$INSTALL_PREFIX" ;; *) if [ -d "$$INSTALL_PREFIX" ]; then abs_prefix="$$(cd -P -- "$$INSTALL_PREFIX" && pwd -P)"; else abs_prefix="$$INSTALL_PREFIX"; fi ;; esac; \
	$(STOP_MATCHING_APP); \
	/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$$abs_appdir/RexPhone.app" 2>/dev/null || true; \
	rm -rf -- "$$abs_appdir/RexPhone.app" "$$abs_prefix/bin/rexphone"

clean:
	rm -rf build
