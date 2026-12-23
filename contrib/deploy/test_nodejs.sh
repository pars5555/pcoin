#!/usr/bin/env bash
# Tests for pcoin-nodejs install / back: a made-up nodejs.org on this machine, signed with a throwaway key.
#   bash contrib/deploy/test_nodejs.sh        (Linux, needs gpg; changes nothing outside a temporary folder)
set -u
TOOL=$(cd "$(dirname "$0")" && pwd)/pcoin-nodejs
W=$(mktemp -d); trap 'kill %1 2>/dev/null; rm -rf "$W"' EXIT; mkdir -p "$W/site" "$W/opt"; cd "$W"
key() { mkdir -m 700 "$W/$1"; gpg --homedir "$W/$1" --batch --quiet --passphrase '' --quick-gen-key "$1 <$1@test>" ed25519 sign never 2>/dev/null; }
key team; key stranger
gpg --homedir "$W/team" --batch --export > "$W/keys.gpg"

release() {  # VERSION KEY [what the program says it is]
  local n=node-v$1-linux-x64; mkdir -p "$W/b/$n/bin" "$W/site/v$1"
  printf '#!/bin/sh\necho v%s\n' "${3:-$1}" > "$W/b/$n/bin/node"; chmod 755 "$W/b/$n/bin/node"
  tar -cJf "$W/site/v$1/$n.tar.xz" -C "$W/b" "$n"; rm -rf "$W/b"
  ( cd "$W/site/v$1"; sha256sum "$n.tar.xz" > "$W/sums"; gpg --homedir "$W/$2" --batch --quiet --yes --clearsign --output SHASUMS256.txt.asc "$W/sums" )
}
release 24.1.0 team; release 24.10.0 team; release 24.9.0 team; release 24.11.0 stranger; release 24.12.0 team; release 24.13.0 team 24.0.9
echo spoilt >> "$W/site/v24.12.0/node-v24.12.0-linux-x64.tar.xz"
echo '[{"version":"v26.0.0","security":true},{"version":"v24.9.0","security":true},{"version":"v24.10.0","security":false},{"version":"v24.1.0","security":true}]' > "$W/site/index.json"
python3 -m http.server 18399 --bind 127.0.0.1 --directory "$W/site" >/dev/null 2>&1 &
for _ in $(seq 50); do curl -fs http://127.0.0.1:18399/index.json >/dev/null 2>&1 && break; sleep 0.1; done
export NODEJS_ROOT="$W/opt" NODEJS_KEYS="$W/keys.gpg" NODEJS_SITE=http://127.0.0.1:18399 NODEJS_UNITS='^no-such-unit'

bad=0; n=0
ok() { n=$((n+1)); if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; bad=$((bad+1)); fi; }
at() { "$W/opt/node24/bin/node" 2>/dev/null; }

out=$(bash "$TOOL" install 2>&1); rc=$?
ok "install without a version takes the highest of the line (24.10.0), not the first in the list and not 26" '[ $rc = 0 ] && [ "$(at)" = v24.10.0 ]'
bash "$TOOL" install 24.9.0 >/dev/null 2>&1
ok "install with a version takes that one" '[ "$(at)" = v24.9.0 ]'
bash "$TOOL" back >/dev/null 2>&1
ok "back returns to the one used before" '[ "$(at)" = v24.10.0 ]'
out=$(bash "$TOOL" install 24.12.0 2>&1); rc=$?
ok "an archive that was changed after signing is refused, the old one stays" '[ $rc != 0 ] && [ "$(at)" = v24.10.0 ] && [ ! -e "$W/opt/node-v24.12.0-linux-x64" ]'
out=$(bash "$TOOL" install 24.11.0 2>&1); rc=$?
ok "a list signed by a stranger is refused, the old one stays" '[ $rc != 0 ] && [ "$(at)" = v24.10.0 ] && [ ! -e "$W/opt/node-v24.11.0-linux-x64" ] && case $out in *"not signed by a key we know"*) true;; *) false;; esac'
out=$(bash "$TOOL" install 24.13.0 2>&1); rc=$?
ok "a program that is not what it says it is is refused" '[ $rc != 0 ] && [ "$(at)" = v24.10.0 ] && [ ! -e "$W/opt/node-v24.13.0-linux-x64" ]'
out=$(bash "$TOOL" install 26.0.0 2>&1); rc=$?; ok "another line is refused" '[ $rc != 0 ] && [ "$(at)" = v24.10.0 ]'
out=$(bash "$TOOL" install '24.1.0/../x' 2>&1); rc=$?; ok "a version with other characters is refused" '[ $rc != 0 ] && [ "$(at)" = v24.10.0 ]'
out=$(NODEJS_KEYS=/nowhere bash "$TOOL" install 24.1.0 2>&1); rc=$?; ok "without the key file nothing is installed" '[ $rc != 0 ] && [ "$(at)" = v24.10.0 ] && [ ! -e "$W/opt/node-v24.1.0-linux-x64" ]'
ok "no temporary folders are left behind" '[ -z "$(ls -A "$W/opt" | grep "^\.node-get")" ]'
echo; [ $bad = 0 ] && echo "ALL $n PASSED" || { echo "$bad of $n FAILED"; exit 1; }
