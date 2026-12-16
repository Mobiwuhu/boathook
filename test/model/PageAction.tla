------------------------------ MODULE PageAction ------------------------------
EXTENDS TLC
CONSTANT Fault
\* One step inside an admitted tab. SessionControl covers other tabs/queues,
\* InputHolds covers holder identity, navigation, shutdown and expiry across steps.
\* A known rejection can preserve an earlier hold. A dispatched input failure, thrown or returned, cannot.
\* Commit means up was sent deliberately. Delivery can precede the caller's timeout.
VARIABLE s
Init == s = [phase |-> "prepare", valid |-> FALSE, touched |-> FALSE,
    owner |-> "none", pending |-> "none", reply |-> "none", drag |-> FALSE,
    commit |-> FALSE, dropped |-> FALSE, busy |-> FALSE, lease |-> "free",
    outcome |-> "none", receipt |-> "none", recovery |-> "ok", gate |-> "open",
    warning |-> FALSE, reading |-> FALSE]
Prepare == /\ s.phase = "prepare"
           /\ \E valid \in BOOLEAN:
                 s' = [s EXCEPT !.valid = valid,
                    !.phase = IF valid \/ Fault = "late" THEN "run" ELSE "done"]
Admit == /\ s.phase = "run"
         /\ \E owner \in {"none", "flow", "cli"}, drag \in BOOLEAN:
             /\ drag => owner # "none"
             /\ s' = [s EXCEPT !.phase = "active", !.owner = owner,
                     !.lease = IF owner = "none" THEN "free" ELSE "held",
                     !.busy = TRUE, !.touched = TRUE, !.drag = drag]
\* For example, keyup Alt while Shift is held. This path sends no input.
RejectRelease == /\ s.phase = "run"
                 /\ \E owner \in {"cli", "flow"}:
                      s' = [s EXCEPT !.phase = "restore", !.owner = owner,
                           !.touched = TRUE, !.lease = "held", !.outcome = "rejected"]
DispatchUp == /\ s.phase = "active" /\ s.drag /\ ~s.commit
              /\ s' = [s EXCEPT !.commit = TRUE]
Open == /\ s.phase = "active" /\ s.reply = "none"
        /\ s' = [s EXCEPT !.pending = "A:1", !.phase = "waiting"]
\* Replies from outside the flow receive no hold token. Match both tab and id.
Answer(id) == /\ s.phase = "waiting" /\ (id = s.pending \/ Fault = "stale")
              /\ (s.owner # "flow" \/ Fault # "owner")
              /\ s' = [s EXCEPT !.pending = "none", !.reply = id, !.phase = "active"]
Abort == /\ s.phase \in {"active", "waiting"}
         /\ s' = [s EXCEPT !.phase = "draining", !.pending = "none",
               !.lease = IF s.owner = "none" THEN "free" ELSE "retiring"]
\* A timeout fences new input. The driver may still be dispatching mouse moves.
Finish == /\ s.phase \in {"active", "draining"}
          /\ \E result \in {"completed", "failed", "timeout"}, delivered \in BOOLEAN:
                /\ (s.phase = "draining") = (result = "timeout")
                /\ delivered => s.commit
                /\ (s.commit /\ result = "completed") => delivered
                /\ s' = [s EXCEPT !.phase = "restore", !.busy = FALSE, !.outcome = result,
                       !.dropped = delivered, !.drag = s.drag /\ ~delivered,
                       !.lease = IF delivered THEN "free" ELSE @]
\* A transient action can leave a pressed key, drag or touch even without a lease.
\* Input uncertainty dominates a coexisting failure to restore background focus.
Recover == /\ s.phase = "restore"
           /\ \E result \in {"ok", "focus", "input"}:
                 /\ result = "input" => s.outcome # "rejected"
                 /\ LET fail == result # "ok" IN
                    s' = [s EXCEPT !.recovery = result,
                     !.gate = CASE result = "input" -> "reopen" [] result = "focus" -> "resume" [] OTHER -> "open",
                     !.warning = fail /\ (s.outcome = "completed" \/ Fault # "mask"),
                     !.receipt = IF fail /\ Fault = "mask" THEN "failed" ELSE s.outcome,
                     !.lease = IF s.lease = "held" /\ (fail
                                \/ (s.outcome = "failed" /\ Fault # "returned")
                                \/ (s.outcome = "rejected" /\ Fault = "lost"))
                               THEN "retiring" ELSE @,
                     !.phase = "release"]
\* If physical cleanup and tab close both fail, the page stays fenced.
Reclaim == /\ s.lease = "retiring" /\ (~s.busy \/ Fault = "early")
           /\ \E released \in BOOLEAN:
                 s' = [s EXCEPT !.dropped = @ \/ (s.drag /\ Fault = "drop"),
                      !.drag = s.drag /\ ~released, !.lease = IF released THEN "free" ELSE "fenced"]
Proceed == /\ s.phase = "release" /\ s.lease # "retiring"
           /\ s' = [s EXCEPT !.phase = IF s.outcome = "completed" /\ s.recovery = "ok"
                                  THEN "observe" ELSE "resume"]
Observe == /\ s.phase = "observe"
           /\ \E timeout \in BOOLEAN:
                 s' = [s EXCEPT !.reading = timeout, !.phase = "settle"]
Drain == /\ s.phase = "settle" /\ s.reading
         /\ s' = [s EXCEPT !.reading = FALSE]
NextStep == /\ s.phase = "settle" /\ (~s.reading \/ Fault = "overlap")
            /\ s' = [s EXCEPT !.phase = "resume"]
\* Probe the same tab after a successful scheduling reset, without replacing its page.
Resume == /\ s.phase = "resume"
          /\ s' = [s EXCEPT !.phase = "done",
                  !.gate = IF @ = "resume" \/ Fault = "unsafeResume" THEN "open" ELSE @]
Next == Prepare \/ Admit \/ RejectRelease \/ DispatchUp \/ Open
        \/ (\E id \in {"A:1", "B:1", "A:0", "omitted"}: Answer(id))
        \/ Abort \/ Finish \/ Recover \/ Reclaim \/ Proceed \/ Observe \/ Drain \/ NextStep \/ Resume
Spec == Init /\ [][Next]_s /\ WF_s(Next)
NoInvalidEffects == s.touched => s.valid
CanResume == s.pending # "none" => ENABLED Answer(s.pending)
ReplyBound == s.reply \in {"none", "A:1"}
DrainBeforeRelease == s.busy /\ s.owner # "none" => s.lease \in {"held", "retiring"}
NoCancelledDrop == s.dropped => s.commit
PreservePriorHold == s.outcome = "rejected" /\ s.recovery = "ok" => s.lease = "held"
OutcomePreserved == s.recovery # "ok" => s.receipt = s.outcome /\ s.warning
Settled == s.phase = "done" => ~s.reading /\ s.pending = "none" /\ ~s.busy
    /\ s.lease # "retiring" /\ (s.lease = "held" => s.receipt \in {"completed", "rejected"} /\ s.recovery = "ok")
\* An otherwise authorized caller must also pass the cross-command hold fence.
AdmitsInput == s.gate = "open" /\ s.lease # "fenced"
SafeToReuse == s.phase = "done" => (AdmitsInput = (s.recovery # "input" /\ s.lease # "fenced"))
Completes == <>(s.phase = "done")
=============================================================================
