#!/bin/sh
set -eu

: "${BOATHOOK_TLC_JAR:?Set BOATHOOK_TLC_JAR to an absolute path to tla2tools.jar}"
java_bin=${BOATHOOK_JAVA:-java}
model_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
work_dir=$(mktemp -d "${TMPDIR:-/tmp}/boathook-tlc.XXXXXXXX")
trap 'rm -rf -- "$work_dir"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cp "$model_dir"/*.tla "$work_dir/"

check() {
  name=$1
  scenario=$name
  fault=none
  violation=''
  case "$name" in
    config-read|config-split|config-restart|config-stale|config-merge|config-resample)
      model=ConfigRestart
      checks='INVARIANTS Explicit Snapshot Follow'
      case "$name" in
        config-read|config-split)
          model=ConfigRead
          checks='INVARIANTS OneRevision BusyOnlyOnConflict
PROPERTY Finishes
CHECK_DEADLOCK FALSE'
          if [ "$name" = config-split ]; then fault=split; violation=OneRevision; fi
          ;;
        config-stale) fault=stale; violation=Follow ;;
        config-merge) fault=merge; violation=Explicit ;;
        config-resample) fault=resample; violation=Snapshot ;;
      esac
      config="$work_dir/$name.cfg"
      printf 'CONSTANT Fault = "%s"\nSPECIFICATION Spec\n%s\n' "$fault" "$checks" > "$config"
      run_model
      return
      ;;
    drain|unbounded|by-admission|session-close)
      model=BoundedDrain
      spec=Guarded
      if [ "$name" = unbounded ]; then spec=NoRecovery; violation=Resolved; fi
      extra=''
      if [ "$name" = by-admission ]; then fault=byAdmission; violation=LiveUse; fi
      if [ "$name" = session-close ]; then extra='INVARIANT NoSessionClose'; violation=NoSessionClose; fi
      config="$work_dir/$name.cfg"
      cat > "$config" <<EOF
CONSTANTS Scenario = "wait" Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION $spec
INVARIANTS TypeOK Exclusive QueueBarrier WorkCoverage FencedShutdown KeepClaim KeepFence
PROPERTIES LiveUse SafeRelease SafeRetirement Resolved
$extra
EOF
      run_model
      return
      ;;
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
    session-dialog)
      scenario=wait
      violation=NoSessionReplyOnB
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

  model=SessionControl
  run_model
}

run_model() {
  log="$work_dir/$name.log"
  status=0
  (
    cd "$work_dir"
    "$java_bin" -Djava.io.tmpdir="$work_dir" -XX:+UseParallelGC -Xmx1536m -cp "$BOATHOOK_TLC_JAR" tlc2.TLC \
      -workers 2 -metadir "$work_dir/$name" -config "$config" "$model"
  ) > "$log" 2>&1 || status=$?

  printf '\n%s\n' "$name"
  if [ -n "$violation" ] && [ "$status" -ne 0 ] && grep -Fq -e "Invariant $violation is violated." -e "Action property $violation is violated." -e "Temporal property $violation was violated" "$log"; then
    if [ "$requested" = all ] || [ "$requested" = config ]; then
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

check_action() {
  name=$1
  model=PageAction
  fault=none
  violation=''
  case "$name" in
    holds|unsafe-holds)
      model=InputHolds
      fault=FALSE
      if [ "$name" = unsafe-holds ]; then fault=TRUE; violation=NoUnownedInput; fi
      ;;
    action) ;;
    late) fault=late; violation=NoInvalidEffects ;;
    owner) fault=owner; violation=CanResume ;;
    stale) fault=stale; violation=ReplyBound ;;
    early) fault=early; violation=DrainBeforeRelease ;;
    drop) fault=drop; violation=NoCancelledDrop ;;
    lost) fault=lost; violation=PreservePriorHold ;;
    mask) fault=mask; violation=OutcomePreserved ;;
    overlap) fault=overlap; violation=Settled ;;
    returned) fault=returned; violation=Settled ;;
    unsafe-resume) fault=unsafeResume; violation=SafeToReuse ;;
  esac
  config="$work_dir/$name.cfg"
  if [ "$model" = InputHolds ]; then
    cat > "$config" <<EOF
CONSTANT Fault = $fault
CHECK_DEADLOCK FALSE
SPECIFICATION Spec
INVARIANTS NoUnownedInput NoDirtyTab ExpiredCannotAdmit
PROPERTY StopsClean
EOF
  else
    cat > "$config" <<EOF
CONSTANT Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION Spec
INVARIANTS NoInvalidEffects CanResume ReplyBound DrainBeforeRelease NoCancelledDrop PreservePriorHold OutcomePreserved Settled SafeToReuse
PROPERTY Completes
EOF
  fi
  run_model
}

requested=${1:-all}
if [ "$requested" = all ] || [ "$requested" = config ]; then
  for scenario_name in config-read config-split config-restart config-stale config-merge config-resample; do
    check "$scenario_name"
  done
  if [ "$requested" = config ]; then exit 0; fi
fi
if [ "$requested" = all ]; then
  for scenario_name in drain unbounded by-admission session-close queue names effects wait observe unsafe-read parallel session-dialog eager-context rebind-name duplicate-name raw-access detached-call; do
    check "$scenario_name"
  done
  for scenario_name in holds unsafe-holds action late owner stale early drop lost mask overlap returned unsafe-resume; do
    check_action "$scenario_name"
  done
else
  case "$requested" in
    holds|unsafe-holds|action|late|owner|stale|early|drop|lost|mask|overlap|returned|unsafe-resume) check_action "$requested" ;;
    *) check "$requested" ;;
  esac
fi
