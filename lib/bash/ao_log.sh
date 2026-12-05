# shellcheck shell=bash
# ao_log.sh -- zero-dependency structured run logging (format ao.log.v1) for Bash >= 4.2.
#
# Writes into the run directory ($PI_AO_RUN_DIR, else ./logs/<name>-<YYYYmmdd-HHMMSS>/):
#   run.log       human log, also written to stderr line by line
#   events.jsonl  one JSON event per line
#
# Usage (safe under `set -euo pipefail`):
#   source "$PI_AO_LOG_LIB/ao_log.sh"
#   ao_start eval "model=$M" n=500     # run.start; installs EXIT/TERM/INT/HUP traps
#   ao_source trainer logs/trainer.log  # declare a child log file
#   ao_phase load                       # starts a phase (ends the previous one)
#   ao_log "message" [debug|info|warn|error] [key=value ...]
#   ao_progress 3 10 [desc]             # events rate-limited to one per 5 s + completion;
#                                       # rate is measured from the phase start if the
#                                       # first call has done > 0 (call with 0 to start the clock)
#   ao_metric step=10 acc=0.5
#   ao_phase_end                        # optional: end the current phase without starting one
#   ao_result succeeded "acc=0.81" [key=value ...] [output=PATH ...]
#   ao_end [succeeded|failed] [summary] # run.end; restores the traps
#
# If the script exits without ao_end, the EXIT trap writes result (failed when the exit
# code is non-zero) and run.end, then exits with the original exit code.
#
# Limitations: the event counter lives in shell variables, so calling ao_* from subshells
# (`( ... )`, pipelines, `$( ... )`) produces duplicate seq numbers -- call them from the
# main shell.  Strings must be valid UTF-8 to yield valid JSON.
#
# Environment: PI_AO_RUN_DIR, PI_AO_RUN_ID, NO_COLOR, AO_LOG_DEBUG (show debug lines).

# bash >= 4.2 is required (associative/indexed arrays, printf -v with array targets, printf %(...)T).
# macOS ships bash 3.2 as /bin/bash: install a newer one (brew install bash) and run the script with it.
if [[ -z ${BASH_VERSINFO-} ]] || ((BASH_VERSINFO[0] < 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] < 2))); then
  echo "ao_log.sh: bash >= 4.2 required, but this is bash ${BASH_VERSION-unknown} ($BASH)." \
    "On macOS run the script with a newer bash (brew install bash; #!/usr/bin/env bash)." >&2
  return 1 2>/dev/null || exit 1
fi

_AO_STARTED=0
_AO_ENDED=0
_AO_SEQ=0
_AO_NAME=""
_AO_DIR=""
_AO_LOG=""
_AO_EV=""
_AO_T0_US=0
_AO_PHASE=""
_AO_PHASE_T0_US=0
_AO_RESULT_STATUS=""
_AO_RESULT_SUMMARY=""
_AO_LAST_DATE=""
_AO_CR=0
_AO_PREV_EXIT_CMD=""
_AO_OWN_SIGS=()
_AO_P_ACTIVE=0
_AO_P_T0_US=0
_AO_P_LAST_EV_US=0
_AO_P_LAST_DRAW_US=0
_AO_P_TOTAL=""
_AO_P_DONE=0
_AO_P_LAST_EV_DONE=-1
_AO_NUM_RE='^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$'
_AO_HAS_PRINTF_T=1 # bash >= 4.2 (checked above)

# control characters 0x01..0x1f, for JSON escaping without forks
_AO_CTRL=()
_ao_i=0
for ((_ao_i = 1; _ao_i < 32; _ao_i++)); do
  printf -v _ao_hex '%02x' "$_ao_i"
  printf -v "_AO_CTRL[$_ao_i]" "\\x$_ao_hex"
done
unset _ao_i _ao_hex

_AO_TTY=0
[[ -t 2 ]] && _AO_TTY=1
_AO_COLOR=0
[[ $_AO_TTY == 1 && -z ${NO_COLOR-} ]] && _AO_COLOR=1

# ------------------------------------------------------------------ time

_ao_strftime() { # fmt epoch_seconds -> _AO_F
  if [[ $_AO_HAS_PRINTF_T == 1 ]]; then
    printf -v _AO_F "%($1)T" "$2"
  else
    _AO_F=$(date -d "@$2" "+$1" 2>/dev/null || date -r "$2" "+$1" 2>/dev/null || date "+$1")
  fi
}

# sets _AO_NOW_US _AO_NOW_ISO _AO_NOW_HMS _AO_NOW_DATE _AO_NOW_TZ _AO_NOW_DT
_ao_now() {
  local s us r ns z
  if [[ -n ${EPOCHREALTIME-} ]]; then
    r=${EPOCHREALTIME/,/.}
    s=${r%%.*}
    us=${r#*.}
  else
    ns=$(date +%s%N 2>/dev/null) || ns=""
    if [[ $ns =~ ^[0-9]{10,}$ ]]; then
      s=${ns:0:${#ns}-9}
      us=${ns:${#ns}-9:6}
    else
      s=$(date +%s)
      us=000000
    fi
  fi
  us=${us:0:6}
  while ((${#us} < 6)); do us+=0; done
  _AO_NOW_US=$((s * 1000000 + 10#$us))
  _ao_strftime '%Y-%m-%d %H:%M:%S %z' "$s"
  _AO_NOW_DATE=${_AO_F:0:10}
  _AO_NOW_HMS=${_AO_F:11:8}
  z=${_AO_F:20}
  if [[ $z =~ ^[+-][0-9]{4}$ ]]; then _AO_NOW_TZ="${z:0:3}:${z:3:2}"; else _AO_NOW_TZ="+00:00"; fi
  _AO_NOW_DT="$_AO_NOW_DATE $_AO_NOW_HMS"
  _AO_NOW_ISO="${_AO_NOW_DATE}T${_AO_NOW_HMS}.${us:0:3}${_AO_NOW_TZ}"
}

_ao_secs() { # microseconds -> _AO_S ("12.345")
  local d=$1
  ((d < 0)) && d=0
  printf -v _AO_S '%d.%03d' $((d / 1000000)) $(((d % 1000000) / 1000))
}

_ao_dur() { # microseconds -> _AO_D ("45s", "1m23s", "2h05m")
  local s=$((($1 + 500000) / 1000000))
  ((s < 0)) && s=0
  if ((s < 60)); then
    _AO_D="${s}s"
  elif ((s < 3600)); then
    printf -v _AO_D '%dm%02ds' $((s / 60)) $((s % 60))
  else
    printf -v _AO_D '%dh%02dm' $((s / 3600)) $(((s % 3600) / 60))
  fi
}

# ------------------------------------------------------------------ JSON

_ao_jstr() { # string -> _AO_J (quoted JSON string)
  local s=$1 bs='\' q='"' i r
  s=${s//"$bs"/"$bs$bs"}
  s=${s//"$q"/"$bs$q"}
  if [[ $s == *[[:cntrl:]]* ]]; then
    s=${s//$'\n'/"${bs}n"}
    s=${s//$'\r'/"${bs}r"}
    s=${s//$'\t'/"${bs}t"}
    s=${s//$'\b'/"${bs}b"}
    s=${s//$'\f'/"${bs}f"}
    for ((i = 1; i < 32; i++)); do
      if [[ $s == *"${_AO_CTRL[i]}"* ]]; then
        printf -v r '\\u%04x' "$i"
        s=${s//"${_AO_CTRL[i]}"/"$r"}
      fi
    done
  fi
  _AO_J="\"$s\""
}

_ao_jval() { # value -> _AO_J (number/bool/null raw, non-finite as string, else string)
  local v=$1
  if [[ $v =~ $_AO_NUM_RE || $v == true || $v == false || $v == null ]]; then
    _AO_J=$v
  else
    case $v in
      nan | NaN | NAN | -nan) _AO_J='"NaN"' ;;
      inf | Inf | INF | infinity | Infinity | +inf) _AO_J='"Infinity"' ;;
      -inf | -Inf | -INF | -infinity | -Infinity) _AO_J='"-Infinity"' ;;
      *) _ao_jstr "$v" ;;
    esac
  fi
}

_ao_kv_obj() { # k=v ... -> _AO_O (JSON object, "{}" if empty); args without '=' become k:true
  local a k out="" kj
  for a in "$@"; do
    if [[ $a == *=* ]]; then
      k=${a%%=*}
      _ao_jstr "$k"
      kj=$_AO_J
      _ao_jval "${a#*=}"
    else
      _ao_jstr "$a"
      kj=$_AO_J
      _AO_J=true
    fi
    out+="${out:+,}$kj:$_AO_J"
  done
  _AO_O="{$out}"
}

_ao_kv_human() { # k=v ... -> _AO_H ("k=v k2=\"a b\"")
  local a k v out=""
  for a in "$@"; do
    if [[ $a == *=* ]]; then
      k=${a%%=*}
      v=${a#*=}
      if [[ -z $v || $v == *[[:space:]]* ]]; then
        _ao_jstr "$v"
        v=$_AO_J
      fi
      out+="${out:+ }$k=$v"
    else
      out+="${out:+ }$a=true"
    fi
  done
  _AO_H=$out
}

# ------------------------------------------------------------------ output

_ao_term() { # line [color]
  local line=$1 c=${2-}
  if [[ $_AO_CR == 1 ]]; then
    printf '\r\033[K' >&2
    _AO_CR=0
  fi
  if [[ $_AO_COLOR == 1 && -n $c ]]; then
    case $c in
      bold) c=$'\033[1m' ;; red) c=$'\033[31m' ;; green) c=$'\033[32m' ;;
      yellow) c=$'\033[33m' ;; dim) c=$'\033[2m' ;; *) c="" ;;
    esac
    printf '%s%s\033[0m\n' "$c" "$line" >&2
  else
    printf '%s\n' "$line" >&2
  fi
}

_ao_raw() { # line [color] -> run.log + terminal
  printf '%s\n' "$1" >>"$_AO_LOG"
  _ao_term "$1" "${2-}"
}

# text [color] [term(1|0)] ; uses the time of the last _ao_now
_ao_human() {
  local text=$1 color=${2-} term=${3-1} label line first=1
  if [[ $_AO_NOW_DATE != "$_AO_LAST_DATE" ]]; then
    _AO_LAST_DATE=$_AO_NOW_DATE
    _ao_raw "--- $_AO_NOW_DATE $_AO_NOW_TZ ---" dim
  fi
  label=${_AO_PHASE:-$_AO_NAME}
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $first == 1 ]]; then
      line="$_AO_NOW_HMS [$label] $line"
      first=0
    else
      line="    $line"
    fi
    printf '%s\n' "$line" >>"$_AO_LOG"
    [[ $term == 1 ]] && _ao_term "$line" "$color"
  done <<<"$text"
  return 0
}

# type level msg data_json [human] [color] [term]
_ao_emit() {
  local type=$1 level=$2 msg=$3 data=$4 line
  _ao_now
  _AO_SEQ=$((_AO_SEQ + 1))
  _ao_secs $((_AO_NOW_US - _AO_T0_US))
  line="{\"v\":1,\"seq\":$_AO_SEQ,\"ts\":\"$_AO_NOW_ISO\",\"elapsed\":$_AO_S,\"type\":\"$type\""
  if [[ -n $_AO_PHASE ]]; then
    _ao_jstr "$_AO_PHASE"
    line+=",\"phase\":$_AO_J"
  fi
  line+=",\"level\":\"$level\""
  if [[ -n $msg ]]; then
    _ao_jstr "$msg"
    line+=",\"msg\":$_AO_J"
  fi
  [[ -n $data && $data != "{}" ]] && line+=",\"data\":$data"
  line+="}"
  printf '%s\n' "$line" >>"$_AO_EV"
  if (($# >= 5)); then
    _ao_human "$5" "${6-}" "${7-1}"
  fi
  return 0
}

_ao_require() {
  if [[ $_AO_STARTED != 1 || $_AO_ENDED == 1 ]]; then
    echo "ao_log.sh: $1 called outside an active run (call ao_start first)" >&2
    return 1
  fi
}

# ------------------------------------------------------------------ public API

ao_start() { # name [k=v ...]
  if [[ $_AO_STARTED == 1 && $_AO_ENDED != 1 ]]; then
    echo "ao_log.sh: ao_start: run '$_AO_NAME' already active" >&2
    return 1
  fi
  if [[ $# -lt 1 || -z $1 ]]; then
    echo "ao_log.sh: usage: ao_start <name> [key=value ...]" >&2
    return 1
  fi
  local name=$1 dir stem i commit="" dirty="" data argv="" a host params params_h
  shift
  _AO_NAME=$name _AO_SEQ=0 _AO_ENDED=0 _AO_PHASE="" _AO_RESULT_STATUS="" _AO_RESULT_SUMMARY=""
  _AO_P_ACTIVE=0 _AO_CR=0
  _ao_now
  _AO_T0_US=$_AO_NOW_US
  _AO_LAST_DATE=$_AO_NOW_DATE
  if [[ -n ${PI_AO_RUN_DIR-} ]]; then
    dir=$PI_AO_RUN_DIR
    mkdir -p -- "$dir"
  else
    mkdir -p logs
    _ao_strftime '%Y%m%d-%H%M%S' $((_AO_NOW_US / 1000000))
    stem="logs/${name//\//_}-$_AO_F"
    dir=$stem
    i=1
    while ! mkdir -- "$dir" 2>/dev/null; do
      i=$((i + 1))
      dir="$stem-$i"
      if ((i > 999)); then
        echo "ao_log.sh: cannot create run directory $stem" >&2
        return 1
      fi
    done
  fi
  _AO_DIR=$(cd -- "$dir" && pwd -P)
  AO_RUN_DIR=$_AO_DIR
  _AO_LOG="$_AO_DIR/run.log"
  _AO_EV="$_AO_DIR/events.jsonl"
  : >>"$_AO_LOG"
  : >>"$_AO_EV"
  _AO_STARTED=1

  # summary data
  host=${HOSTNAME:-$(hostname 2>/dev/null || echo unknown)}
  if [[ -r /proc/$$/cmdline ]] && ((BASH_VERSINFO[0] > 4 || BASH_VERSINFO[1] >= 4)); then
    local -a av=()
    mapfile -d '' -t av </proc/$$/cmdline || true
    for a in "${av[@]}"; do
      _ao_jstr "$a"
      argv+="${argv:+,}$_AO_J"
    done
  fi
  if [[ -z $argv ]]; then
    _ao_jstr "$0"
    argv=$_AO_J
  fi
  if commit=$(git rev-parse HEAD 2>/dev/null) && [[ -n $commit ]]; then
    if [[ -n $(git status --porcelain --untracked-files=no 2>/dev/null) ]]; then dirty=true; else dirty=false; fi
  else
    commit=""
  fi
  _ao_kv_obj "$@"
  params=$_AO_O
  _ao_kv_human "$@"
  params_h=$_AO_H
  _ao_jstr "$name"
  data="{\"name\":$_AO_J,\"params\":$params,\"argv\":[$argv]"
  _ao_jstr "$PWD"
  data+=",\"cwd\":$_AO_J"
  _ao_jstr "$host"
  data+=",\"host\":$_AO_J,\"pid\":$$"
  _ao_jstr "$_AO_DIR"
  data+=",\"run_dir\":$_AO_J,\"lang\":\"bash\""
  if [[ -n ${PI_AO_RUN_ID-} ]]; then
    _ao_jstr "$PI_AO_RUN_ID"
    data+=",\"run_id\":$_AO_J"
  fi
  [[ -n $commit ]] && data+=",\"git_commit\":\"$commit\",\"git_dirty\":$dirty"
  data+="}"

  local head="=== $name start $_AO_NOW_DT $_AO_NOW_TZ"
  [[ -n $params_h ]] && head+=" | $params_h"
  _ao_raw "$head ===" bold
  _ao_emit run.start info "$name start" "$data"
  local ctx=""
  if [[ -n $commit ]]; then
    ctx="commit=${commit:0:12}"
    [[ $dirty == true ]] && ctx+="+dirty"
    ctx+=" "
  fi
  ctx+="host=$host dir=$_AO_DIR"
  _ao_human "$ctx"

  # traps
  local prev
  prev=$(trap -p EXIT)
  _AO_PREV_EXIT_CMD=""
  if [[ -n $prev ]]; then
    prev=${prev#trap -- }
    prev=${prev% EXIT}
    eval "_AO_PREV_EXIT_CMD=$prev"
  fi
  trap '_ao_on_exit' EXIT
  _AO_OWN_SIGS=()
  local sig code
  for sig in TERM:143 INT:130 HUP:129; do
    code=${sig#*:}
    sig=${sig%%:*}
    if [[ -z $(trap -p "$sig") ]]; then
      # shellcheck disable=SC2064
      trap "_AO_SIGNAL=$sig; exit $code" "$sig"
      _AO_OWN_SIGS+=("$sig")
    fi
  done
  return 0
}

_ao_end_phase() { # [failed]
  [[ -z $_AO_PHASE ]] && return 0
  _ao_now
  local d=$((_AO_NOW_US - _AO_PHASE_T0_US)) word=done level=info extra=""
  if [[ ${1-} == failed ]]; then
    word=failed level=error extra=',"status":"failed"'
  fi
  _ao_secs "$d"
  _ao_dur "$d"
  local color=""
  [[ $level == error ]] && color=red
  _ao_emit phase.end "$level" "$_AO_PHASE $word" "{\"duration\":$_AO_S$extra}" "$word ($_AO_D)" "$color"
  _AO_PHASE=""
  return 0
}

ao_phase() { # name
  _ao_require ao_phase || return 1
  _ao_end_phase
  _ao_now
  _AO_PHASE=$1
  _AO_PHASE_T0_US=$_AO_NOW_US
  _ao_emit phase.start info "start" "" "start"
}

ao_phase_end() {
  _ao_require ao_phase_end || return 1
  _ao_end_phase
}

ao_log() { # message [level] [k=v ...]
  _ao_require ao_log || return 1
  local msg=${1-} level=info prefix="" color="" term=1 data=""
  shift || true
  case ${1-} in
    debug | info | warn | error) level=$1; shift ;;
    warning) level=warn; shift ;;
  esac
  case $level in
    debug) prefix="debug " color=dim; [[ -z ${AO_LOG_DEBUG-} ]] && term=0 ;;
    warn) prefix="WARN " color=yellow ;;
    error) prefix="ERROR " color=red ;;
  esac
  local human="$prefix$msg"
  if (($# > 0)); then
    _ao_kv_obj "$@"
    data=$_AO_O
    _ao_kv_human "$@"
    human+=" $_AO_H"
  fi
  _ao_emit log "$level" "$msg" "$data" "$human" "$color" "$term"
}

ao_metric() { # step=N k=v ...
  _ao_require ao_metric || return 1
  _ao_kv_obj "$@"
  local data=$_AO_O
  _ao_kv_human "$@"
  _ao_emit metric info "" "$data" "metric $_AO_H"
}

ao_source() { # name path
  _ao_require ao_source || return 1
  local n=$1 p=$2 data
  _ao_jstr "$n"
  data="{\"name\":$_AO_J"
  _ao_jstr "$p"
  data+=",\"path\":$_AO_J}"
  _ao_emit source info "source $n" "$data" "source $n → $p"
}

ao_result() { # succeeded|failed [summary] [k=v ...] [output=PATH ...]
  _ao_require ao_result || return 1
  local status=${1-} summary=${2-} a outs="" extra=() data level=info color=""
  case $status in
    succeeded | failed) ;;
    *)
      echo "ao_log.sh: ao_result: status must be succeeded or failed (got '$status')" >&2
      return 1
      ;;
  esac
  shift
  (($# > 0)) && shift
  for a in "$@"; do
    if [[ $a == output=* ]]; then
      _ao_jstr "${a#output=}"
      outs+="${outs:+,}$_AO_J"
    else
      extra+=("$a")
    fi
  done
  _ao_jstr "$summary"
  data="{\"status\":\"$status\",\"summary\":$_AO_J"
  [[ -n $outs ]] && data+=",\"outputs\":[$outs]"
  local human="result $status"
  [[ -n $summary ]] && human+=" | $summary"
  local hk=""
  if ((${#extra[@]} > 0)); then
    _ao_kv_obj "${extra[@]}"
    [[ $_AO_O != "{}" ]] && data+=",${_AO_O:1:${#_AO_O}-2}"
    _ao_kv_human "${extra[@]}"
    hk=$_AO_H
  fi
  local ho=""
  for a in "$@"; do
    [[ $a == output=* ]] && ho+="${ho:+,}${a#output=}"
  done
  [[ -n $ho ]] && hk+="${hk:+ }outputs=$ho"
  [[ -n $hk ]] && human+=" | $hk"
  data+="}"
  _AO_RESULT_STATUS=$status
  _AO_RESULT_SUMMARY=$summary
  if [[ $status == failed ]]; then level=error color=red; fi
  _ao_emit result "$level" "${summary:-$status}" "$data" "$human" "$color"
}

ao_progress() { # n total [desc]
  _ao_require ao_progress || return 1
  local n=${1:-0} total=${2-} desc=${3-}
  _ao_now
  local now=$_AO_NOW_US
  if [[ $_AO_P_ACTIVE != 1 || $total != "$_AO_P_TOTAL" ]] || ((n < _AO_P_DONE)); then
    # a tracker first seen with n > 0 started with the current phase (or the run)
    local t0=$now
    if ((n > 0)); then
      t0=$_AO_T0_US
      [[ -n $_AO_PHASE ]] && t0=$_AO_PHASE_T0_US
    fi
    _AO_P_ACTIVE=1 _AO_P_T0_US=$t0 _AO_P_LAST_EV_US=$now _AO_P_LAST_DRAW_US=0
    _AO_P_TOTAL=$total _AO_P_LAST_EV_DONE=-1
  fi
  _AO_P_DONE=$n
  local el=$((now - _AO_P_T0_US)) complete=0
  ((el < 1)) && el=1
  [[ -n $total ]] && ((n >= total)) && complete=1
  # stats
  local rm=$((n * 1000000000 / el)) r2 rate eta="null" eta_h="" pct="" human
  printf -v rate '%d.%03d' $((rm / 1000)) $((rm % 1000))
  printf -v r2 '%02d' $(((rm % 1000) / 10))
  if [[ -n $total ]] && ((n > 0)); then
    local ed=$(((total - n) * el / n / 100000))
    ((ed < 0)) && ed=0
    eta="$((ed / 10)).$((ed % 10))"
    _ao_dur $((ed * 100000))
    eta_h=" eta $_AO_D"
  fi
  if [[ -n $total ]] && ((total > 0)); then pct=" $((100 * n / total))%"; fi
  _ao_dur "$el"
  human="progress ${desc:+$desc }$n/${total:-?}$pct $((rm / 1000)).$r2/s elapsed $_AO_D$eta_h"
  # terminal redraw (TTY only)
  if [[ $_AO_TTY == 1 && $complete == 0 ]] && ((now - _AO_P_LAST_DRAW_US >= 200000)); then
    _AO_P_LAST_DRAW_US=$now
    printf '\r\033[K%s [%s] %s' "$_AO_NOW_HMS" "${_AO_PHASE:-$_AO_NAME}" "$human" >&2
    _AO_CR=1
  fi
  if { [[ $complete == 1 ]] || ((now - _AO_P_LAST_EV_US >= 5000000)); } && ((n != _AO_P_LAST_EV_DONE)); then
    _AO_P_LAST_EV_US=$now
    _AO_P_LAST_EV_DONE=$n
    local data="{\"done\":$n,\"total\":${total:-null},\"rate\":$rate,\"eta\":$eta"
    if [[ -n $desc ]]; then
      _ao_jstr "$desc"
      data+=",\"desc\":$_AO_J"
    fi
    data+="}"
    local term=1
    [[ $_AO_TTY == 1 && $complete == 0 ]] && term=0
    _ao_emit progress info "" "$data" "$human" "" "$term"
  fi
  [[ $complete == 1 ]] && _AO_P_ACTIVE=0
  return 0
}

_ao_finish() { # status summary [exit_code]
  local status=$1 summary=$2 code=${3-} word color
  _ao_now
  local d=$((_AO_NOW_US - _AO_T0_US))
  _ao_secs "$d"
  local data="{\"status\":\"$status\",\"duration\":$_AO_S"
  [[ -n $code ]] && data+=",\"exit_code\":$code"
  data+="}"
  if [[ $status == succeeded ]]; then word=SUCCEEDED color=green; else word=FAILED color=red; fi
  local level=info
  [[ $status == failed ]] && level=error
  _ao_emit run.end "$level" "$_AO_NAME $word" "$data"
  _ao_dur "$d"
  _ao_raw "=== $_AO_NAME $word | ${summary:-$status} | total $_AO_D ===" "$color"
  _AO_ENDED=1
}

_ao_restore_traps() {
  local sig
  if [[ -n $_AO_PREV_EXIT_CMD ]]; then
    # shellcheck disable=SC2064
    trap "$_AO_PREV_EXIT_CMD" EXIT
  else
    trap - EXIT
  fi
  for sig in ${_AO_OWN_SIGS[@]+"${_AO_OWN_SIGS[@]}"}; do trap - "$sig"; done
  _AO_OWN_SIGS=()
}

ao_end() { # [succeeded|failed] [summary]
  _ao_require ao_end || return 1
  local status=${1-} summary=${2-}
  _ao_end_phase
  if [[ -n $status || -z $_AO_RESULT_STATUS ]]; then
    ao_result "${status:-succeeded}" "$summary" || return 1
  fi
  _ao_finish "$_AO_RESULT_STATUS" "$_AO_RESULT_SUMMARY"
  _ao_restore_traps
  return 0
}

_ao_on_exit() {
  local rc=$?
  set +e +u
  if [[ $_AO_STARTED == 1 && $_AO_ENDED != 1 ]]; then
    if ((rc == 0)); then
      _ao_end_phase
      [[ -z $_AO_RESULT_STATUS ]] && ao_result succeeded ""
      _ao_finish "$_AO_RESULT_STATUS" "$_AO_RESULT_SUMMARY" 0
    else
      local reason="exit code $rc"
      [[ -n ${_AO_SIGNAL-} ]] && reason+=" (SIG$_AO_SIGNAL)"
      _ao_end_phase failed
      _ao_emit log error "$reason" "{\"exit_code\":$rc}" "ERROR script exited: $reason" red
      if [[ $_AO_RESULT_STATUS != failed ]]; then
        ao_result failed "$reason"
      fi
      _ao_finish failed "$_AO_RESULT_SUMMARY" "$rc"
    fi
  fi
  if [[ -n $_AO_PREV_EXIT_CMD ]]; then
    (exit "$rc")
    eval "$_AO_PREV_EXIT_CMD"
  fi
  exit "$rc"
}
