#!/usr/bin/env bash
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/perch-nvim.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/perch" <<'EOF'
#!/usr/bin/env bash
set -eu
case "$1" in
  list)
    printf '%s\n' '[{"id":"omp:first","provider":"omp","kind":"session","title":"First","cwd":null,"status":"idle","send":true},{"id":"omp:second","provider":"omp","kind":"session","title":null,"status":"idle","send":true},{"id":"omp:readonly","kind":"session","send":false},{"id":"omp:pid-1","kind":"process","send":true}]'
    ;;
  send)
    printf '%s\n' "$2" > "$PERCH_TEST_OUTPUT"
    cat >> "$PERCH_TEST_OUTPUT"
    printf 'send\n' >> "$PERCH_TEST_OUTPUT.count"
    if [ "${PERCH_TEST_FAIL:-}" = 1 ]; then
      printf '%s\n' '{"accepted":null}'
      exit 1
    fi
    if [ "${PERCH_TEST_FAIL:-}" = unknown ]; then
      printf '%s\n' '{"accepted":null}'
      exit 0
    fi
    printf '%s\n' '{"accepted":true}'
    ;;
  *) exit 2 ;;
esac
EOF
chmod +x "$tmp/perch"
export PERCH_TEST_ROOT="$root" PERCH_TEST_OUTPUT="$tmp/sent" PATH="$tmp:$PATH"
nvim --headless -u NONE -l "$root/test/nvim_perch_test.lua"
test -f "$tmp/sent.done"
