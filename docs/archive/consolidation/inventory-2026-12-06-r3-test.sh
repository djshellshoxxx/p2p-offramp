#!/usr/bin/env bash
# Regression test for inventory-2026-12-06-r3.py: shallow clone must be refused (also under python -O);
# full clone must pass and classify a merged side branch as ancestor-of-main.
set -euo pipefail
GEN="$(cd "$(dirname "$0")" && pwd)/inventory-2026-12-06-r3.py"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
git -c init.defaultBranch=main init -q "$T/src"; cd "$T/src"
c(){ echo "$1" >"$1"; git add "$1"; git -c user.name=t -c user.email=t@t commit -qm "$1"; }
c a; git checkout -qb side; c s; git checkout -q main; c b
git -c user.name=t -c user.email=t@t merge -q --no-ff side -m m; c d
: >"$T/prs3.tsv"
git clone -q --mirror "$T/src" "$T/bare"
git clone -q "file://$T/bare" "$T/full"; cd "$T/full"; git fetch -q origin '+refs/heads/*:refs/remotes/origin/*'
M=$(git rev-parse origin/main)
python3 "$GEN" "$T" "$T/out.json" "$M" >/dev/null
python3 -c "import json,sys;d=json.load(open('$T/out.json'));r={b['branch']:b for b in d['branches']};sys.exit(0 if r['side']['graph_patch_class']=='ancestor-of-main' and r['side']['ahead']==0 else 1)"
echo "PASS full clone"
git clone -q --depth 1 --no-single-branch "file://$T/bare" "$T/shallow"; cd "$T/shallow"
for opt in "" "-O"; do
  if python3 $opt "$GEN" "$T" "$T/s.json" "$M" 2>"$T/err"; then echo "FAIL shallow accepted ($opt)"; exit 1; fi
  grep -q 'REFUSED: shallow' "$T/err" || { echo "FAIL wrong refusal ($opt)"; cat "$T/err"; exit 1; }
  echo "PASS shallow refused ${opt:-(normal)}"
done
# Divergent empty (no-content) commit: must not crash; recorded separately, excluded from patch arithmetic.
git -c init.defaultBranch=main init -q "$T/e"; cd "$T/e"
c a; git checkout -qb empty-side; git -c user.name=t -c user.email=t@t commit -q --allow-empty -m empty; git checkout -q main; c b
git clone -q --mirror "$T/e" "$T/ebare"; git clone -q "file://$T/ebare" "$T/efull"; cd "$T/efull"; git fetch -q origin '+refs/heads/*:refs/remotes/origin/*'
EM=$(git rev-parse origin/main); E=$(git rev-parse origin/empty-side)
for opt in "" "-O"; do
  python3 $opt "$GEN" "$T" "$T/e.json" "$EM" >/dev/null
  python3 -c "import json,sys;d=json.load(open('$T/e.json'));r={b['branch']:b for b in d['branches']}['empty-side'];sys.exit(0 if r['unmatched_commits']==[] and r['no_content_commits']==['$E'] and r['graph_patch_class']=='patch-equivalent-candidate' else 1)"
  echo "PASS empty commit ${opt:-(normal)}"
done
