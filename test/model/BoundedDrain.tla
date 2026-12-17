--------------------------- MODULE BoundedDrain ---------------------------
EXTENDS SessionControl

\* A scoped refinement for Scenario="wait". One request holds A, the other
\* holds the context. Restrict new calls to one slot per step. The environment
\* may withhold any or all replies, including shutdown confirmation.
VARIABLE mode
vars == <<s,mode>>
Initial == Init /\ mode = "normal"
Draining(r) == Phase(r) = "draining" /\ HasWork(r)
PageLocal == Draining("left") /\ Held("left") = "A" /\ "A" \in s.open

Local ==
    /\ s.shutdown = "open"
    /\ \/ \E r \in Requests: Expire(r) \/ Admit(r) \/ ExecutionTimeout(r) \/ Start(r)
       \/ \E r \in Requests: Release(r) /\ mode = "normal"
       \/ \E r \in Requests: \E k \in 1..MaxSteps(r): RetireWork(r,k)
       \/ \E r \in Requests, i \in Slots: FinishPageUse(r,i)
    /\ UNCHANGED mode

\* These outcomes are optional. Neither JS nor Chrome owes us a response.
External ==
    /\ s.shutdown = "open"
    /\ \/ Submit("left", "A") \/ Submit("flow",Context)
       \/ \E r \in Requests: QueueClock(r) \/ Dispatch(r,1)
       \/ \E r \in Requests: \E k \in 1..MaxSteps(r):
              \/ Return(r,k) \/ CleanupSettled(r,k) \/ CallSettled(r,k,1)
              \/ \E p \in Pages: BeginPageUse(r,r,k,p,1)
    /\ UNCHANGED mode

\* Timer events do not require a browser reply. Closing a tab is itself
\* an in-flight operation. The same lane stays reserved through confirmation.
TryPageClose ==
    /\ mode = "normal" /\ PageLocal
    /\ mode' = "closingPage" /\ UNCHANGED s
PageClosed ==
    /\ mode = "closingPage" /\ Close("A") /\ mode' = "awaitCleanup"
PageDrained ==
    /\ mode = "awaitCleanup" /\ ~HasWork("left")
    /\ mode' = "normal" /\ UNCHANGED s
FenceSession ==
    /\ \/ mode = "normal" /\ ~PageLocal /\ (\E r \in Active: Draining(r))
       \/ mode = "closingPage"
       \/ mode = "awaitCleanup" /\ HasWork("left")
    /\ DriverFailed /\ mode' = "stopping"
ConfirmStop ==
    /\ mode = "stopping" /\ ContextClosed /\ mode' = "stopped"
Unconfirmed ==
    /\ mode = "stopping" /\ mode' = "needsRecovery" /\ UNCHANGED s

Control == Local \/ TryPageClose \/ PageDrained \/ FenceSession \/ Unconfirmed
Transitions == Control \/ External \/ PageClosed \/ ConfirmStop
Guarded == Initial /\ [][Transitions]_vars /\ WF_vars(Control)
\* Only the owner's timers and local transitions have fairness. A fenced
\* session has no further admissions, and is never counted as safely stopped.
Resolved == \A r \in Requests: (r \in Queued \union Active) ~>
                  (Phase(r) \in Terminals \/ mode = "needsRecovery")
KeepClaim == mode \in {"closingPage","awaitCleanup"} => Held("left") = "A"
KeepFence == mode = "needsRecovery" => s.shutdown = "closing" /\ Active # {} /\ Queued = {}

\* Suppress the bounded escalation to demonstrate the missing-response case.
NoRecovery == Initial /\ [][Local \/ External]_vars /\ WF_vars(Local)
===========================================================================
