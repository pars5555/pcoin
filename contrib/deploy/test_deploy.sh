#!/bin/bash
# Runs the real deploy.sh against a throw-away repository and docroot. It needs
# no root and touches nothing outside its own folder; run it on Linux:
#
#   bash contrib/deploy/test_deploy.sh [path/to/deploy.sh]
#
# The paths in the script are replaced on the way in, so what is tested is the
# file that gets installed, not a copy of its logic.
set -u
T=$(mktemp -d /var/tmp/deptest.XXXXXX); trap 'rm -rf "$T"' EXIT
D=$(readlink -f "${1:-$(dirname "$0")/deploy.sh}")
mkdir -p $T/up/site/docs $T/www $T/docs
cd $T/up && git init -q -b main . && git config user.email t@example.invalid && git config user.name t
good='<!doctype html><html><head><title>PCoin — good</title><meta property="og:title" content="PCoin — good"></head><body>Is it safe ? yes</body></html>'
printf '%s\n' "$good" > site/index.html; printf '%s\n' "$good" > site/docs/index.html; git add -A; git commit -qm one
sed -e "s#^REPO_URL=.*#REPO_URL=\"$T/up\"#" -e "s#^CHECKOUT=.*#CHECKOUT=\"$T/co\"#" \
    -e "s#^OWNER=.*#OWNER=\"$(id -u):$(id -g)\"#" -e "s#^LAST_REV_FILE=.*#LAST_REV_FILE=\"$T/rev\"#" \
    -e "s#/var/www/pc.am|https://pc.am#$T/www|file://$T/www/index.html?#" \
    -e "s#/var/www/docs.pc.am|https://docs.pc.am#$T/docs|file://$T/docs/index.html?#" \
    -e "s#/var/backups/pcoin-deploy#$T/bak#" -e "s#^\[ \"\$(id -u)\" = \"0\" \].*#:#" $D > $T/d.sh
grep -c "$T" $T/d.sh
ok=0; bad=0
t(){ if [ "$2" = "$3" ]; then ok=$((ok+1)); echo "  ok   $1"; else bad=$((bad+1)); echo "  FAIL $1: wanted '$2' got '$3'"; fi; }
out=$(bash $T/d.sh 2>&1); rc=$?; t "good pages go out" "0 yes" "$rc $(cmp -s $T/up/site/index.html $T/www/index.html && echo yes)"
[ $rc = 0 ] || echo "$out" | tail -8
# a question mark in the title
sed -i 's/PCoin — good<\/title>/PCoin ? better<\/title>/' site/index.html; git commit -qam two
out=$(bash $T/d.sh 2>&1); rc=$?; t "a title with a lost dash is refused" "5 yes" "$rc $(grep -q 'PCoin — good' $T/www/index.html && echo yes)"
t "it names the page" "yes" "$(echo "$out" | grep -q 'index.html:1:' && echo yes)"
out=$(bash $T/d.sh --dry-run 2>&1); rc=$?; t "the dry run says so too" "5" "$rc"
printf '%s\n' "$good" | sed 's/og:title" content="PCoin — good/og:title" content="PCoin \xef\xbf\xbd good/' > site/index.html; git commit -qam three
bash $T/d.sh >/dev/null 2>&1; t "a replacement character is refused" "5" "$?"
printf '%s\n' "$good" | sed 's/—/\xc3\xa2\xe2\x82\xac\xe2\x80\x9d/' > site/index.html; git commit -qam four
bash $T/d.sh >/dev/null 2>&1; t "a doubly encoded dash is refused" "5" "$?"
printf 'PCoin \x97 x\n' > site/docs/index.html; printf '%s\n' "$good" > site/index.html; git commit -qam five
out=$(bash $T/d.sh 2>&1); t "a page that is not UTF-8 is refused" "5" "$?"
printf '%s\n' "$good" > site/docs/index.html; printf '%s<!-- new -->\n' "$good" > site/index.html; git commit -qam six
bash $T/d.sh >/dev/null 2>&1; t "the repaired page goes out" "0 yes" "$? $(cmp -s site/index.html $T/www/index.html && echo yes)"
# a copy that breaks off
printf '%s<!-- newer -->\n' "$good" > site/index.html; git commit -qam seven
mkdir $T/bin; cat > $T/bin/cp <<'C'
#!/bin/bash
/bin/cp "$@"; for a; do :; done; case "$a" in *.stage.*) truncate -s 20 "$a";; esac; exit 0
C
chmod +x $T/bin/cp
before=$(sha256sum < $T/www/index.html)
PATH=$T/bin:$PATH bash $T/d.sh >$T/o 2>&1; rc=$?
t "a copy that broke off never replaces a page" "4 yes" "$rc $([ "$before" = "$(sha256sum < $T/www/index.html)" ] && echo yes)"
t "no half file is left behind" "0" "$(ls $T/www | grep -c stage)"
t "the marker is not moved on" "no" "$([ "$(cat $T/rev)" = "$(git rev-parse HEAD)" ] && echo yes || echo no)"
echo "$ok ok, $bad failed"; [ $bad = 0 ]
