.DEFAULT_GOAL := build
CODE ?= code
export npm_config_update_notifier := false

.PHONY: deps install install-extension build test package clean cleanall

deps: node_modules/.stamp

node_modules/.stamp: package.json package-lock.json
	npm ci --no-audit --no-fund
	touch $@

build: deps
	npm run build

test: build
	npm test

package: deps
	npm run package

install: package
	$(MAKE) install-extension

install-extension:
	node scripts/install.cjs "$(CODE)"

clean:
	rm -rf build

cleanall: clean
	rm -rf node_modules