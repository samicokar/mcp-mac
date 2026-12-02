.PHONY: test check dev smoke-ro

test:
	MCP_MAC_DISABLE_LIVE_OS=1 npm test

check:
	npm run check

dev:
	npm run dev

smoke-ro:
	npx tsx scripts/smoke-ro.ts
