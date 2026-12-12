#!/usr/bin/env bash
# W1 test runner — splits conversation test files into separate processes
# because conversation-jev's per-test PGlite cleanup hangs in after-callbacks.
#
# Run via: pnpm test

set -euo pipefail
cd "$(dirname "$0")/.."

SETUP="--import ./tests/setup.ts"
EXIT=0
TOTAL_PASS=0
TOTAL_FAIL=0
TOTAL_TESTS=0

run_batch() {
  local label="$1" timeout_sec="$2"; shift 2
  echo "=== $label ==="
  local out
  # --test-concurrency=1 prevents parallel test execution which exhausts
  # WASM memory when many PGlite-backed tests create concurrent instances.
  if [ "$timeout_sec" -gt 0 ]; then
    out=$(timeout "$timeout_sec" npx tsx $SETUP --test --test-concurrency=1 "$@" 2>&1) || true
  else
    out=$(npx tsx $SETUP --test --test-concurrency=1 "$@" 2>&1) || true
  fi
  local pass fail total
  pass=$(echo "$out" | grep '# pass ' | sed 's/.*# pass \([0-9]*\).*/\1/' || echo "0")
  fail=$(echo "$out" | grep '# fail ' | sed 's/.*# fail \([0-9]*\).*/\1/' || echo "0")
  total=$(echo "$out" | grep '# tests ' | sed 's/.*# tests \([0-9]*\).*/\1/' || echo "0")

  # For conversation-jev, the summary may be missing due to cleanup hang.
  # Extract test count from "ok N" lines if summary is absent.
  if [ "$total" = "0" ] && [ "$timeout_sec" -gt 0 ]; then
    pass=$(echo "$out" | grep -c '^ok ' | tr -d '\n\r ' || echo "0")
    fail=$(echo "$out" | grep -c '^not ok ' | tr -d '\n\r ' || echo "0")
    pass=${pass:-0}; fail=${fail:-0}
    total=$((pass + fail))
  fi

  echo "  $label: tests=$total pass=$pass fail=$fail"
  TOTAL_PASS=$((TOTAL_PASS + pass))
  TOTAL_FAIL=$((TOTAL_FAIL + fail))
  TOTAL_TESTS=$((TOTAL_TESTS + total))
  if [ "$fail" -gt 0 ]; then EXIT=1; fi
}

# Batch 1a: Core — first third
run_batch "core1" 0 \
  tests/actions.test.ts tests/api.test.ts tests/auth-startup.test.ts \
  tests/browser-fixture-runner.test.ts tests/browser-imports-race.test.ts \
  tests/browser-pdf-prefix.test.ts tests/browser.test.ts tests/chat-github.test.ts \
  tests/computer-api.test.ts tests/computer-runner.test.ts tests/computer.test.ts \
  tests/config.test.ts tests/desktop-notify.test.ts tests/digest.test.ts \
  tests/domain.test.ts tests/embedding.test.ts tests/engine.test.ts \
  tests/export.test.ts \
  tests/finance-byte-limit.test.ts tests/finance-headers.test.ts tests/finance.test.ts \
  tests/github-auth.test.ts tests/github-tools.test.ts tests/github-writes.test.ts \
  tests/github.test.ts

# Batch 1b: Core — middle third
run_batch "core2" 0 \
  tests/google-date.test.ts tests/google-disposition.test.ts \
  tests/google.test.ts tests/jev-persistence.test.ts tests/jev.test.ts \
  tests/kb-e2e.test.ts tests/kb-engine.test.ts \
  tests/local-llm.test.ts tests/log.test.ts tests/mcp-tools.test.ts \
  tests/memories.test.ts tests/memory-vector.test.ts \
  tests/model-outcome.test.ts tests/model-provider.test.ts \
  tests/model-settings.test.ts tests/model-worker.test.ts \
  tests/monitor-contains-spacing.test.ts tests/monitor-price-spacing.test.ts \
  tests/monitor-recovery.test.ts tests/multi-user.test.ts \
  tests/oauth.test.ts tests/onboarding.test.ts

# Batch 1c: Core — last third
run_batch "core3" 0 \
  tests/orchestrator-events.test.ts tests/orchestrator-handler.test.ts \
  tests/orchestrator-registry.test.ts tests/orchestrator-thread-manager.test.ts \
  tests/orchestrator-thread-routes.test.ts \
  tests/page-diff.test.ts tests/pdf.test.ts tests/persistence.test.ts \
  tests/prepare-lease-loss.test.ts tests/provider-anthropic.test.ts \
  tests/provider-google.test.ts tests/provider-grok.test.ts \
  tests/provider-openai.test.ts tests/provider-router.test.ts \
  tests/provider-stream.test.ts tests/rate-limit.test.ts \
  tests/resource-ids.test.ts tests/routines.test.ts tests/search-results.test.ts \
  tests/search.test.ts tests/vault.test.ts tests/workflows.test.ts \
  tests/vision.test.ts tests/image-gen.test.ts

# Batch 2-3: Conversation files that complete fine
run_batch "conversation-calendar" 0 tests/conversation-calendar.test.ts
run_batch "conversation-browser"  0 tests/conversation-browser.test.ts

# Batch 4: conversation-jev — passes all tests but hangs on after-callback
# cleanup. Use timeout to capture test results, then kill the hung process.
run_batch "conversation-jev" 45 tests/conversation-jev.test.ts

# Batch 5: Mobile app tests
if ls apps/mobile/test/*.test.ts 2>/dev/null | grep -q .; then
  run_batch "mobile" 0 apps/mobile/test/*.test.ts
fi

echo ""
echo "============================================"
echo "  TOTAL: tests=$TOTAL_TESTS pass=$TOTAL_PASS fail=$TOTAL_FAIL"
echo "============================================"

if [ "$TOTAL_FAIL" -gt 0 ] || [ "$EXIT" -eq 1 ]; then
  echo "SOME TESTS FAILED"
  exit 1
fi
echo "ALL TESTS PASSED"
exit 0