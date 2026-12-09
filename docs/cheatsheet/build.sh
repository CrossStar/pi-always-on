#!/usr/bin/env bash
# 编译命令速查表：docs/cheatsheet/cheatsheet.tex → cheatsheet.pdf（XeLaTeX，TeX Live 不在 PATH 时找常见安装位置）
set -o pipefail
ts() { date +%H:%M:%S; }
cd "$(dirname "$0")" || exit 1
start=$(date +%s)
echo "=== cheatsheet build start $(date '+%F %T %z') | $(pwd)/cheatsheet.tex ==="
if ! command -v xelatex >/dev/null 2>&1; then
  for d in /usr/local/texlive/*/bin/x86_64-linux "$HOME"/.TinyTeX/bin/*; do
    if [ -x "$d/xelatex" ]; then export PATH="$d:$PATH"; break; fi
  done
fi
command -v xelatex >/dev/null 2>&1 || { echo "$(ts) [build] 找不到 xelatex"; echo "=== cheatsheet build FAILED ==="; exit 1; }
echo "$(ts) [build] xelatex $(command -v xelatex)"
for pass in 1 2; do
  echo "$(ts) [build] pass $pass"
  if ! xelatex -interaction=nonstopmode -halt-on-error cheatsheet.tex >build.log 2>&1; then
    tail -20 build.log
    echo "=== cheatsheet build FAILED | see build.log ==="
    exit 1
  fi
done
over=$(grep -c "Overfull" build.log)
pages=$(grep -o "Output written on cheatsheet.pdf ([0-9]* page" build.log | grep -o "[0-9]* page" | grep -o "[0-9]*")
rm -f cheatsheet.aux cheatsheet.out
echo "$(ts) [build] pages=${pages:-?} overfull=$over"
echo "=== cheatsheet build done | cheatsheet.pdf | $(( $(date +%s) - start ))s ==="
