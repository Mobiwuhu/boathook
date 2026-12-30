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
    transaction|transaction-queue|transaction-late|transaction-release)
      model=ConfigTransaction
      case "$name" in
        transaction-queue) fault=queue; violation=Responds ;;
        transaction-late) fault=late; violation=Responds ;;
        transaction-release) fault=release; violation=Confirmed ;;
      esac
      config="$work_dir/$name.cfg"
      cat > "$config" <<EOF
CONSTANT Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION Spec
INVARIANT Confirmed
PROPERTY Responds
EOF
      run_model
      return
      ;;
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
    invocation|miss-abort|shared-signal|late-dispatch|borrow|abort-throw|callback-throw|dismiss|skip-dispose|stale-release|wait-callback|wait-remote|late-effect)
      model=Invocation
      fault=$name
      witness=''
      case "$name" in
        invocation) fault=none ;;
        miss-abort|shared-signal|wait-callback|wait-remote) violation=Progress ;;
        late-dispatch|borrow) violation=Isolated ;;
        abort-throw|callback-throw) violation=Contained ;;
        dismiss) violation=KeepDialog ;;
        skip-dispose) violation=CleanupFirst ;;
        stale-release) violation=OwnsNext ;;
        late-effect) fault=none; violation=NoLateEffect; witness=$violation ;;
      esac
      config="$work_dir/$name.cfg"
      cat > "$config" <<EOF
CONSTANT Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION Spec
INVARIANTS Contained CleanupFirst OwnsNext $witness
PROPERTIES Isolated KeepDialog Progress
EOF
      run_model
      return
      ;;
    viewport|viewport-legacy|viewport-exclusive|viewport-write|viewport-rollback)
      model=ViewportDrain
      independent=Independent
      case "$name" in
        viewport-legacy) fault=legacy; independent=''; violation=Recovers ;;
        viewport-exclusive) fault=exclusive; violation=Independent ;;
        viewport-write) fault=waitWrite; violation=Recovers ;;
        viewport-rollback) fault=waitRollback; violation=Recovers ;;
      esac
      config="$work_dir/$name.cfg"
      cat > "$config" <<EOF
CONSTANTS Scenario = "queue" Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION ViewportSpec
INVARIANTS TypeOK Exclusive WorkCoverage $independent
PROPERTIES SafeRelease SafeRetirement Recovers
EOF
      run_model
      return
      ;;
    barrier|barrier-call|barrier-cleanup|barrier-session)
      model=BoundedDrain
      case "$name" in
        barrier-call) fault=pageCall; violation=PeerRuns ;;
        barrier-cleanup) fault=pageCleanup; violation=PeerRuns ;;
        barrier-session) fault=sessionWait; violation=PeerRuns ;;
      esac
      config="$work_dir/$name.cfg"
      cat > "$config" <<EOF
CONSTANTS Scenario = "queue" Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION BarrierSpec
INVARIANTS TypeOK Exclusive QueueBarrier WorkCoverage PreserveBrowser
PROPERTIES SafeRelease SafeRetirement PeerRuns
EOF
      run_model
      return
      ;;
    hold-barrier|hold-barrier-late|hold-barrier-early)
      model=BoundedDrain
      case "$name" in
        hold-barrier-late) fault=lateCheck; violation=HoldResolved ;;
        hold-barrier-early) fault=earlyCheck; violation=EarlierRelease ;;
      esac
      config="$work_dir/$name.cfg"
      cat > "$config" <<EOF
CONSTANTS Scenario = "queue" Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION HoldSpec
INVARIANTS TypeOK Exclusive QueueBarrier EarlierRelease
PROPERTIES SafeRelease SameTabFIFO HoldResolved
EOF
      run_model
      return
      ;;
    drain|unbounded|tab-close|session-close)
      model=BoundedDrain
      if [ "$name" = unbounded ]; then fault=unbounded; violation=Resolved; fi
      if [ "$name" = tab-close ]; then fault=closeTab; violation=PreserveBrowser; fi
      if [ "$name" = session-close ]; then fault=closeSession; violation=PreserveBrowser; fi
      config="$work_dir/$name.cfg"
      cat > "$config" <<EOF
CONSTANTS Scenario = "wait" Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION Guarded
INVARIANTS PreserveBrowser TypeOK Exclusive QueueBarrier WorkCoverage FencedShutdown
PROPERTIES SafeRelease SafeRetirement Resolved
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
    if [ "$requested" = all ] || [ "$requested" = except-wait ] || [ "$requested" = config ]; then
      printf 'Expected trace found for %s\n' "$violation"
    else
      cat "$log"
    fi
    return 0
  fi
  if [ -z "$violation" ] && [ "$status" -eq 0 ] && grep -Fq 'Model checking completed. No error has been found.' "$log"; then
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
    holds|unsafe-holds|reuse-fenced|other-tab|holds-stall)
      model=InputHolds
      witness=''
      properties='RevokedSettles StopsSettled'
      if [ "$name" = holds-stall ]; then fault=waitInput; violation=RevokedSettles; properties=$violation; fi
      if [ "$name" = other-tab ]; then violation=NoIndependentTab; witness=$violation; fi
      if [ "$name" = unsafe-holds ]; then fault=unowned; violation=NoUnownedInput; fi
      if [ "$name" = reuse-fenced ]; then fault=reuse; violation=FencedCannotAdmit; fi
      ;;
    action) ;;
    action-stall) fault=waitInput; violation=Completes ;;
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
CONSTANT Fault = "$fault"
CHECK_DEADLOCK FALSE
SPECIFICATION Spec
INVARIANTS NoUnownedInput NoDirtyTab ExpiredCannotAdmit FencedCannotAdmit $witness
PROPERTIES $properties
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
if [ "$requested" = all ] || [ "$requested" = except-wait ] || [ "$requested" = config ]; then
  for scenario_name in config-read config-split config-restart config-stale config-merge config-resample; do
    check "$scenario_name"
  done
  if [ "$requested" = config ]; then exit 0; fi
fi
check_remaining() {
  for scenario_name in transaction transaction-queue transaction-late transaction-release viewport viewport-legacy viewport-exclusive viewport-write viewport-rollback barrier barrier-call barrier-cleanup barrier-session hold-barrier hold-barrier-late hold-barrier-early; do
    check "$scenario_name"
  done
  for scenario_name in invocation miss-abort shared-signal late-dispatch borrow abort-throw callback-throw dismiss skip-dispose stale-release wait-callback wait-remote late-effect drain unbounded tab-close session-close queue names effects observe unsafe-read parallel session-dialog eager-context rebind-name duplicate-name raw-access detached-call; do
    check "$scenario_name"
  done
  for scenario_name in holds holds-stall unsafe-holds reuse-fenced other-tab action action-stall late owner stale early drop lost mask overlap returned unsafe-resume; do
    check_action "$scenario_name"
  done
}

if [ "$requested" = except-wait ]; then
  check_remaining
elif [ "$requested" = all ]; then
  # The wait graph takes about as long as the other scenarios combined.
  # Run it in a separate TLC workspace and propagate either failure.
  sh "$model_dir/check.sh" wait &
  wait_graph=$!
  check_remaining &
  remaining=$!
  failed=0
  wait "$wait_graph" || failed=1
  wait "$remaining" || failed=1
  exit "$failed"
else
  case "$requested" in
    holds|holds-stall|unsafe-holds|reuse-fenced|other-tab|action|action-stall|late|owner|stale|early|drop|lost|mask|overlap|returned|unsafe-resume) check_action "$requested" ;;
    *) check "$requested" ;;
  esac
fi
