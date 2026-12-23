--------------------------- MODULE BoundedDrain ---------------------------
EXTENDS SessionControl

\* A scoped refinement for Scenario="wait". One request holds A, the other
\* holds the context. Restrict new calls to one slot per step. The environment
\* may withhold any or all replies, including shutdown confirmation.
VARIABLES mode, owner, target
vars == <<s,mode,owner,target>>
control == <<mode,owner,target>>
Initial == Init /\ mode = "normal" /\ owner = None /\ target = None
Draining(r) == Phase(r) = "draining" /\ HasWork(r)
\* Authority is acquired from a live use, including one under session-wide admission.
CanInterrupt(r,p) == Draining(r) /\ UsesPage(r,p) /\ p \in s.open

Local ==
    /\ s.shutdown = "open"
    /\ \/ \E r \in Requests: Expire(r) \/ Admit(r) \/ ExecutionTimeout(r) \/ Start(r)
       \/ \E r \in Requests: Release(r) /\ mode = "normal"
       \/ \E r \in Requests: \E k \in 1..MaxSteps(r): RetireWork(r,k)
       \/ \E r \in Requests, i \in Slots: FinishPageUse(r,i)
    /\ UNCHANGED control

\* These outcomes are optional. Neither JS nor Chrome owes us a response.
External ==
    /\ s.shutdown = "open"
    /\ \/ Submit("left", "A") \/ Submit("session",Context)
       \/ \E r \in Requests: QueueClock(r) \/ Dispatch(r,1)
       \/ \E r \in Requests: \E k \in 1..MaxSteps(r):
              \/ Return(r,k) \/ CleanupSettled(r,k) \/ CallSettled(r,k,1)
              \/ \E p \in Pages: BeginPageUse(r,r,k,p,1)
    /\ UNCHANGED control

\* Timer events do not require a browser reply. Closing a tab is itself
\* an in-flight operation. The same lane stays reserved through confirmation.
TryPageClose ==
    /\ mode = "normal"
    /\ \E r \in Active, p \in Pages:
          /\ CanInterrupt(r,p)
          /\ owner' = r /\ target' = IF Fault = "byAdmission" THEN Held(r) ELSE p
    /\ mode' = "closingPage" /\ UNCHANGED s
PageClosed ==
    /\ mode = "closingPage" /\ Close(target) /\ mode' = "awaitCleanup"
    /\ UNCHANGED <<owner,target>>
PageDrained ==
    /\ mode = "awaitCleanup" /\ ~HasWork(owner)
    /\ mode' = "normal" /\ UNCHANGED <<s,owner,target>>
FenceSession ==
    /\ \/ mode = "normal" /\ (\E r \in Active: Draining(r) /\ (\A p \in Pages: ~CanInterrupt(r,p)))
       \/ mode = "closingPage"
       \/ mode = "awaitCleanup" /\ HasWork(owner)
    /\ DriverFailed /\ mode' = "stopping" /\ UNCHANGED <<owner,target>>
ConfirmStop ==
    /\ mode = "stopping" /\ ContextClosed /\ mode' = "stopped" /\ UNCHANGED <<owner,target>>
Unconfirmed ==
    /\ mode = "stopping" /\ mode' = "needsRecovery" /\ UNCHANGED <<s,owner,target>>

Control == Local \/ TryPageClose \/ PageDrained \/ FenceSession \/ Unconfirmed
Transitions == Control \/ External \/ PageClosed \/ ConfirmStop
Guarded == Initial /\ [][Transitions]_vars /\ WF_vars(Control)
\* Only the owner's timers and local transitions have fairness. A fenced
\* session has no further admissions, and is never counted as safely stopped.
Resolved == \A r \in Requests: (r \in Queued \union Active) ~>
                  (Phase(r) \in Terminals \/ mode = "needsRecovery")
KeepClaim == mode \in {"closingPage","awaitCleanup"} => owner \in Active /\ Held(owner) # None
\* Validate the interrupt at claim time. A call may settle before close returns.
LiveUse == [][mode # "closingPage" /\ mode' = "closingPage" =>
                target' \in Pages /\ CanInterrupt(owner',target')]_vars
NoSessionClose == ~(mode = "closingPage" /\ owner = "session" /\ target = "B")
KeepFence == mode = "needsRecovery" => s.shutdown = "closing" /\ Active # {} /\ Queued = {}

\* Suppress the bounded escalation to demonstrate the missing-response case.
NoRecovery == Initial /\ [][Local \/ External]_vars /\ WF_vars(Local)
===========================================================================
