#!/usr/bin/env bash
# Enforces ARCHITECTURE.md's rules, as far as a plain-text search can.
# This cannot catch: a new file that reimplements `new Client(` under a
# different local name or import alias, a tenantKey()/tenantObjectName()
# caller that ignores the returned string and builds its own anyway, a
# secret smuggled through an intermediate variable before reaching a
# forbidden file, or anything that depends on runtime behavior rather than
# source text. It fails (not passes) if an expected folder or file is
# missing, or if a search command itself errors, so a broken check can
# never silently report everything as fine.
set -u
fail=0

check() {
  local rule="$1" description="$2"
  shift 2
  local hits
  if ! hits=$("$@" 2>&1); then
    if [ -n "$hits" ]; then
      echo "ERROR running check for $rule: $hits"
      fail=1
    fi
    return
  fi
  if [ -n "$hits" ]; then
    echo "FAIL $rule: $description"
    echo "$hits" | sed 's/^/  /'
    fail=1
  fi
}

if [ ! -d src ] || [ ! -d widgets ] || [ ! -d test ]; then
  echo "ERROR: expected src/, widgets/ and test/ to exist — run this from the step folder root."
  exit 1
fi

# Rule 1: only db.ts constructs a pg Client.
check "Rule 1 (db.ts owns connections)" \
  "new Client( found outside src/db.ts — every connection must come from withDb/forTenant/withTenantConnection" \
  bash -c 'grep -rn "new Client(" src/*.ts | grep -v "^src/db.ts:"'

# Rule 2: KV keys / Durable Object names built only via tenant.ts's helpers,
# never by hand-concatenating "org:" + orgId elsewhere. Weak proxy (see
# ARCHITECTURE.md): this only catches a literal "org:" template/string
# build outside tenant.ts, not every way to bypass the helper, and skips
# comment lines (// or a /** */ block's * lines) to avoid flagging a doc
# comment that merely mentions the key shape.
check "Rule 2 (tenant key helpers)" \
  "a hand-built \"org:\" key/name found outside src/tenant.ts — use tenantKey()/tenantObjectName() instead" \
  bash -c 'grep -rnE "\"org:|\x27org:|\`org:" src/*.ts | grep -v "^src/tenant.ts:" | grep -vE ":\s*(//|\*)"'

# Rule 3: each secret has exactly one reader.
check "Rule 3a (BETTER_AUTH_SECRET owner)" \
  "env.BETTER_AUTH_SECRET read outside src/auth.ts" \
  bash -c 'grep -rn "env\.BETTER_AUTH_SECRET" src/*.ts | grep -v "^src/auth.ts:"'
check "Rule 3b (REQUEST_STATE_SECRET owner)" \
  "env.REQUEST_STATE_SECRET read outside src/index.ts" \
  bash -c 'grep -rn "env\.REQUEST_STATE_SECRET" src/*.ts | grep -v "^src/index.ts:"'

# Rule 4: tools never import the database driver directly.
check "Rule 4 (no driver import in tools)" \
  "src/index.ts imports \"pg\" directly — tools must go through db.ts" \
  bash -c 'grep -n "from \"pg\"" src/index.ts'

# Rule 5: no tool input schema carries a company or user id — enforced by
# running the existing schema-walk test rather than re-implementing it as
# a second, parallel grep-based check.
if ! npx vitest run test/tenant.test.ts -t "no tool accepts" >/tmp/check-architecture-rule5.log 2>&1; then
  echo "FAIL Rule 5 (no orgId/userId in tool input): test/tenant.test.ts's \"no tool accepts a company or user id as input\" failed"
  tail -n 20 /tmp/check-architecture-rule5.log | sed 's/^/  /'
  fail=1
fi
rm -f /tmp/check-architecture-rule5.log

# Rule 6: widgets import nothing server-side.
check "Rule 6 (widgets are presentational)" \
  "a widget imports the database driver, server source, or reads env" \
  bash -c 'grep -rnE "from \"pg\"|from \x27pg\x27|from \"\.\./src/|from \x27\.\./src/|\benv\.[A-Za-z_]" widgets/'

if [ "$fail" -ne 0 ]; then
  echo ""
  echo "Architecture check failed. See ARCHITECTURE.md for what each rule means and why."
  exit 1
fi

echo "Architecture check passed: all 6 rules hold."
