------------------------------- MODULE Invocation -------------------------------
CONSTANT Fault
VARIABLE s

\* One invocation and its successor on the same page. The script uses a
\* dedicated driver port. A managed command can await an in-process callback.
Init == \E kind \in {"script", "managed"}:
    s = [kind |-> kind, phase |-> IF kind = "script" THEN "opening" ELSE "running",
         owner |-> "old", cancelled |-> FALSE, pending |-> FALSE,
         remote |-> "idle", dialog |-> "none", late |-> FALSE, error |-> "none"]

Open ==
    /\ s.phase = "opening"
    /\ s' = [s EXCEPT !.phase = IF s.cancelled /\ Fault # "miss-abort"
                               THEN "revoked" ELSE "running"]

\* Timeouts and unexpected disconnects revoke the same authority. A plugin
\* can stop event propagation or throw while the host cancels its own wait.
Cancel ==
    /\ ~s.cancelled /\ s.phase \in {"opening", "running"}
    /\ s' = [s EXCEPT !.cancelled = TRUE,
             !.phase = IF @ = "opening" \/ (s.kind = "managed" /\ Fault = "shared-signal")
                       THEN @ ELSE "revoked",
             !.error = IF s.kind = "script" THEN @
                       ELSE IF Fault = "abort-throw" THEN "unhandled" ELSE "logged"]

\* Queue a worker message or enter an asynchronous callback before revocation.
StartCall ==
    /\ s.phase = "running" /\ ~s.cancelled /\ ~s.pending /\ s.remote = "idle"
    /\ s' = [s EXCEPT !.pending = TRUE]
Dispatch ==
    /\ s.pending
    /\ LET allowed == \/ ~s.cancelled
                      \/ s.kind = "script" /\ Fault = "late-dispatch"
                      \/ s.kind = "managed" /\ s.owner = "new" /\ Fault = "borrow"
       IN s' = [s EXCEPT !.pending = FALSE, !.remote = IF allowed THEN "sent" ELSE @]
Reject ==
    /\ s.pending /\ s.kind = "managed"
    /\ s' = [s EXCEPT !.pending = FALSE,
             !.error = CASE Fault = "callback-throw" /\ s.cancelled -> "unhandled"
                         [] s.cancelled -> "discarded"
                         [] OTHER -> "command"]

\* Browser effects and message delivery have no progress assumption.
Effect ==
    /\ s.remote = "sent"
    /\ s' = [s EXCEPT !.remote = "reply", !.late = s.owner = "new"]
Reply ==
    /\ s.remote = "reply"
    /\ s' = [s EXCEPT !.remote = "done",
             !.owner = IF Fault = "stale-release" /\ @ = "new" THEN "none" ELSE @]
OpenDialog ==
    /\ s.kind = "script" /\ s.remote = "sent" /\ s.dialog = "none"
    /\ s' = [s EXCEPT !.dialog = "open"]
Answer ==
    /\ s.dialog = "open" /\ s.owner = "new"
    /\ s' = [s EXCEPT !.dialog = "answered"]
Dispose ==
    /\ s.phase = "revoked"
    /\ Fault # "wait-callback" \/ s.kind # "managed" \/ ~s.pending
    /\ Fault # "wait-remote" \/ s.remote \notin {"sent", "reply"}
    /\ s' = [s EXCEPT !.phase = "disposed",
             !.dialog = IF Fault = "dismiss" /\ @ = "open" THEN "answered" ELSE @]
Release ==
    /\ s.phase = "disposed" \/ (Fault = "skip-dispose" /\ s.phase = "revoked")
    /\ s.owner = "old"
    /\ s' = [s EXCEPT !.owner = "none"]
NextOwner ==
    /\ s.owner = "none" /\ s.phase = "disposed"
    /\ s' = [s EXCEPT !.phase = "next", !.owner = "new"]

Local == Open \/ Dispose \/ Release \/ NextOwner
External == Cancel \/ StartCall \/ Dispatch \/ Reject \/ Effect \/ Reply \/ OpenDialog \/ Answer
Spec == Init /\ [][Local \/ External]_s /\ WF_s(Local)
Isolated == [][s.cancelled /\ s.remote = "idle" => s'.remote # "sent"]_s
KeepDialog == [][s.dialog = "open" /\ ~Answer => s'.dialog = "open"]_s
Contained == s.error # "unhandled"
CleanupFirst == s.owner # "old" => s.phase \in {"disposed", "next"}
OwnsNext == s.phase = "next" => s.owner = "new"
Progress == s.cancelled ~> (s.phase = "next")
\* Reachability witness, checked as an intentionally false invariant.
NoLateEffect == ~(s.kind = "script" /\ s.late)
=================================================================================
