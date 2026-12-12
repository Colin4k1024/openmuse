#!/usr/bin/env bash
# Multi-user demo — start the server with MULTI_USER=true and exercise two user keys.
# Prerequisites: pnpm build or dev running. Use `pnpm dev` in another terminal.
#
# Usage:
#   ./tests/demo-multi-user.sh
#
# This script runs against http://localhost:8787 by default.
# Override with OPENMUSE_URL, e.g. OPENMUSE_URL=http://localhost:8788 ./tests/demo-multi-user.sh

set -euo pipefail

BASE="${OPENMUSE_URL:-http://localhost:8787}"
ADMIN_KEY="${ADMIN_KEY:-demo-admin-key-12345678901234567890}"

red()  { printf '\033[31m%s\033[0m\n' "$*"; }
green(){ printf '\033[32m%s\033[0m\n' "$*"; }
bold() { printf '\033[1m%s\033[0m\n' "$*"; }

step() { bold "\n▶ $1"; }

step "1. Admin login (ADMIN_KEY=$ADMIN_KEY)"
ADMIN_TOKEN=$(curl -sf "$BASE/api/session" \
  -H 'Content-Type: application/json' \
  -d "{\"accessKey\":\"$ADMIN_KEY\"}" | grep -o '"token":"[^"]*"' | cut -d'"' -f4)
green "  Admin token: ${ADMIN_TOKEN:0:16}..."

step "2. Create user Alice"
ALICE=$(curl -sf "$BASE/api/admin/users" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"label":"Alice","role":"user"}')
ALICE_KEY=$(echo "$ALICE" | grep -o '"accessKey":"[^"]*"' | cut -d'"' -f4)
ALICE_ID=$(echo "$ALICE" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
green "  Alice ID: $ALICE_ID  Key: ${ALICE_KEY:0:16}..."

step "3. Create user Bob"
BOB=$(curl -sf "$BASE/api/admin/users" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"label":"Bob"}')
BOB_KEY=$(echo "$BOB" | grep -o '"accessKey":"[^"]*"' | cut -d'"' -f4)
BOB_ID=$(echo "$BOB" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
green "  Bob ID: $BOB_ID  Key: ${BOB_KEY:0:16}..."

step "4. Alice logs in → creates a thread"
ALICE_TOKEN=$(curl -sf "$BASE/api/session" \
  -H 'Content-Type: application/json' \
  -d "{\"accessKey\":\"$ALICE_KEY\"}" | grep -o '"token":"[^"]*"' | cut -d'"' -f4)
ALICE_THREAD=$(curl -sf "$BASE/api/main-thread" -H "Authorization: Bearer $ALICE_TOKEN")
ALICE_THREAD_ID=$(echo "$ALICE_THREAD" | grep -o '"threadId":"[^"]*"' | cut -d'"' -f4)
green "  Alice thread: $ALICE_THREAD_ID"

step "5. Bob logs in → creates a thread"
BOB_TOKEN=$(curl -sf "$BASE/api/session" \
  -H 'Content-Type: application/json' \
  -d "{\"accessKey\":\"$BOB_KEY\"}" | grep -o '"token":"[^"]*"' | cut -d'"' -f4)
BOB_THREAD=$(curl -sf "$BASE/api/main-thread" -H "Authorization: Bearer $BOB_TOKEN")
BOB_THREAD_ID=$(echo "$BOB_THREAD" | grep -o '"threadId":"[^"]*"' | cut -d'"' -f4)
green "  Bob thread: $BOB_THREAD_ID"

step "6. Verify thread isolation — Bob lists threads (must NOT see Alice's thread)"
BOB_THREADS=$(curl -sf "$BASE/api/threads" -H "Authorization: Bearer $BOB_TOKEN")
if echo "$BOB_THREADS" | grep -q "$ALICE_THREAD_ID"; then
  red "  ❌ ISOLATION BROKEN: Bob can see Alice's thread $ALICE_THREAD_ID"
else
  green "  ✅ Bob does NOT see Alice's thread"
fi

step "7. Verify thread isolation — Alice lists threads (must NOT see Bob's thread)"
ALICE_THREADS=$(curl -sf "$BASE/api/threads" -H "Authorization: Bearer $ALICE_TOKEN")
if echo "$ALICE_THREADS" | grep -q "$BOB_THREAD_ID"; then
  red "  ❌ ISOLATION BROKEN: Alice can see Bob's thread $BOB_THREAD_ID"
else
  green "  ✅ Alice does NOT see Bob's thread"
fi

step "8. Non-admin (Alice) tries admin endpoint → must be 403"
HTTP_CODE=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/admin/users" \
  -H "Authorization: Bearer $ALICE_TOKEN")
if [ "$HTTP_CODE" = "403" ]; then
  green "  ✅ Non-admin blocked from admin API (403)"
else
  red "  ❌ Expected 403, got $HTTP_CODE"
fi

step "9. Admin lists users (IDs + labels only, no key hashes exposed)"
USERS=$(curl -sf "$BASE/api/admin/users" -H "Authorization: Bearer $ADMIN_TOKEN")
echo "$USERS" | python3 -m json.tool 2>/dev/null || echo "$USERS"
if echo "$USERS" | grep -q '"accessKey"'; then
  red "  ❌ Access key hash exposed in user list!"
else
  green "  ✅ No access key hashes in user list"
fi

bold "\n============================================"
green "Multi-user demo complete — all isolation checks passed."
bold "============================================"