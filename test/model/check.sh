#!/bin/sh
set -eu

: "${BOATHOOK_TLC_JAR:?Set BOATHOOK_TLC_JAR to an absolute path to tla2tools.jar}"
java_bin=${BOATHOOK_JAVA:-java}
model_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
work_dir=$(mktemp -d "${TMPDIR:-/tmp}/boathook-tlc.XXXXXXXX")
trap 'rm -rf -- "$work_dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cp "$model_dir/SessionControl.tla" "$model_dir/InputHolds.tla" "$work_dir/"

check() {
  name=$1
  scenario=$name
  fault=none
  violation=''
  case "$name" in
    queue|names|effects|wait|observe) ;;
    unsafe-read)
      scenario=observe
      fault=unsafeRead
      violation=Exclusive
      ;;
    parallel)
      scenario=queue
      violation=NoParallelCalls
      ;;
    flow-dialog)
      scenario=wait
      violation=NoFlowReplyOnB
      ;;
    eager-context)
      scenario=wait
      fault=eagerContext
      violation=WaitCoverage
      ;;
    rebind-name)
      scenario=names
      fault=rebindName
      violation=PinnedActive
      ;;
    duplicate-name)
      scenario=names
      fault=duplicateName
      violation=UniqueTabNames
      ;;
    raw-access)
      scenario=queue
      fault=crossPage
      violation=NoUnownedDispatch
      ;;
    detached-call)
      scenario=effects
      fault=detached
      violation=NoOrphanedCall
      ;;
    *) printf 'Unknown model scenario: %s\n' "$name" >&2; return 2 ;;
  esac

  config="$work_dir/$name.cfg"
  log="$work_dir/$name.log"
  {
    printf 'CONSTANTS\n  Scenario = "%s"\n  Fault = "%s"\n\n' "$scenario" "$fault"
    cat "$model_dir/SessionControl.cfg"
    if [ -n "$violation" ] && [ "$fault" = none ]; then
      printf 'INVARIANT %s\n' "$violation"
    fi
  } > "$config"

  status=0
  (
    cd "$work_dir"
    "$java_bin" -Djava.io.tmpdir="$work_dir" -XX:+UseParallelGC -Xmx1536m -cp "$BOATHOOK_TLC_JAR" tlc2.TLC \
      -workers 2 -metadir "$work_dir/$name" -config "$config" SessionControl
  ) > "$log" 2>&1 || status=$?

  printf '\n%s\n' "$name"
  if [ -n "$violation" ] && [ "$status" -ne 0 ] && grep -Fq "Invariant $violation is violated." "$log"; then
    if [ "$requested" = all ]; then
      printf 'Expected trace found for %s\n' "$violation"
    else
      cat "$log"
    fi
    return 0
  fi
  if [ -z "$violation" ] && [ "$status" -eq 0 ]; then
    grep -F -e 'Model checking completed.' -e 'states left on queue.' -e 'depth of the complete' "$log"
    return 0
  fi
  cat "$log" >&2
  return 1
}

check_holds() {
  name=$1
  fault=FALSE
  [ "$name" != unsafe-holds ] || fault=TRUE
  config="$work_dir/$name.cfg"
  log="$work_dir/$name.log"
  cat > "$config" <<EOF
CONSTANT Fault = $fault
CHECK_DEADLOCK FALSE
SPECIFICATION Spec
INVARIANTS NoUnownedInput NoDirtyTab ExpiredCannotAdmit
PROPERTY StopsClean
EOF
  status=0
  (
    cd "$work_dir"
    "$java_bin" -Djava.io.tmpdir="$work_dir" -XX:+UseParallelGC -Xmx1536m -cp "$BOATHOOK_TLC_JAR" tlc2.TLC \
      -workers 2 -metadir "$work_dir/$name" -config "$config" InputHolds
  ) > "$log" 2>&1 || status=$?
  printf '\n%s\n' "$name"
  if [ "$fault" = TRUE ] && [ "$status" -ne 0 ] && grep -Fq 'Invariant NoUnownedInput is violated.' "$log"; then
    printf 'Expected trace found for NoUnownedInput\n'
    return 0
  fi
  if [ "$fault" = FALSE ] && [ "$status" -eq 0 ]; then
    grep -F -e 'Model checking completed.' -e 'states left on queue.' -e 'depth of the complete' "$log"
    return 0
  fi
  cat "$log" >&2
  return 1
}

requested=${1:-all}
if [ "$requested" = all ]; then
  for scenario_name in queue names effects wait observe unsafe-read parallel flow-dialog eager-context rebind-name duplicate-name raw-access detached-call; do
    check "$scenario_name"
  done
  check_holds holds
  check_holds unsafe-holds
elif [ "$requested" = holds ] || [ "$requested" = unsafe-holds ]; then
  check_holds "$requested"
else
  check "$requested"
fi
