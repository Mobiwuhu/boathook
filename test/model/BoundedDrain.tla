--------------------------- MODULE BoundedDrain ---------------------------
EXTENDS SessionControl

\* Model ordinary browser and plugin waits. The remote peer may never
\* answer. Calls here represent the local right to wait and dispatch,
\* not a guarantee that an external action has stopped. Input cleanup
\* and explicit shutdown have their own models.
Abandon(r) ==
    /\ Phase(r) = "draining" /\ HasWork(r)
    /\ Fault # "unbounded"
    /\ \/ Return(r, Work(r).number)
       \/ \E i \in Slots: CallSettled(r, Work(r).number, i)
       \/ /\ Work(r).returned /\ NoLiveCalls(r)
          /\ CleanupSettled(r, Work(r).number)

Local ==
    \/ \E r \in Requests: Expire(r) \/ Admit(r) \/ CancelExecution(r) \/ Start(r) \/ Release(r) \/ Abandon(r)
    \/ \E r \in Requests: \E k \in 1..MaxSteps(r): RetireWork(r,k)
    \/ \E r \in Requests, i \in Slots: FinishPageUse(r,i)

External ==
    \/ Submit("left", "A") \/ Submit("session",Context)
    \/ \E r \in Requests: QueueClock(r) \/ Dispatch(r,1)
    \/ \E r \in Requests: \E k \in 1..MaxSteps(r):
           \/ Return(r,k) \/ CleanupSettled(r,k) \/ CallSettled(r,k,1)
           \/ \E p \in Pages: BeginPageUse(r,r,k,p,1)

\* Negative controls restore the destructive policies independently.
Escalate ==
    \E r \in Active:
        /\ Phase(r) = "draining" /\ HasWork(r)
        /\ \/ Fault = "closeTab" /\ (\E p \in s.open: UsesPage(r,p) /\ Close(p))
           \/ Fault = "closeSession" /\ DriverFailed

Guarded == Init /\ [][Local \/ External \/ Escalate]_s /\ WF_s(Local)
PreserveBrowser == s.shutdown = "open" /\ s.open = InitialPages
Resolved == \A r \in Requests: (r \in Queued \union Active) ~> Phase(r) \in Terminals

\* A page stalls, an exclusive command queues, then a healthy page requests
\* a read. Neither queue expiry nor a browser restart can satisfy this test.
BarrierSetup ==
    \/ Submit("left", "A") \/ Admit("left") \/ BeginWork("left", "A")
    \/ BeginPageUse("left", "left", 1, "A", 1) \/ Dispatch("left", 1)
    \/ HasDispatchedCall("left") /\ Submit("session", Context)
    \/ Phase("session") = "queued" /\ Submit("right", "B")
    \/ Phase("right") = "queued" /\ CancelExecution("left")
    \/ Admit("session") \/ BeginWork("session", Context)
    \/ HasWork("session") /\ CancelExecution("session")
    \/ Admit("right")

\* Local expiry can retire a page call, its separate cleanup, or a session
\* wait before a configuration change has started. No remote reply is fair.
BarrierLocal ==
    \/ BarrierSetup
    \/ \E r \in {"left", "session"}:
        /\ Phase(r) = "draining"
        /\ \/ Fault # "pageCall" /\ CallSettled(r, 1, 1)
           \/ (r # "session" \/ Fault # "sessionWait") /\ Return(r, 1)
           \/ (r # "left" \/ Fault # "pageCleanup") /\ CleanupSettled(r, 1)
           \/ RetireWork(r, 1) \/ Release(r)
BarrierReply == \E r \in {"left", "session"}: Phase(r) = "draining" /\ Abandon(r)
BarrierSpec == Init /\ [][BarrierLocal \/ BarrierReply]_s /\ WF_s(BarrierLocal)
PeerRuns == <> (Phase("right") = "running")

\* B waits for A's keyup. Submit the release and the exclusive request in
\* either order. No queue deadline, hold expiry or cancellation can help.
RejectHeld ==
    /\ Phase("session") = "queued" /\ Phase("right") # "done"
    /\ Fault # "lateCheck"
    /\ \/ Fault = "earlyCheck"
       \/ Phase("right") = "new"
       \/ Phase("right") = "queued" /\ Earlier("session", "right")
    /\ s' = [s EXCEPT !.request["session"].phase = "notStarted"]
FinishPage(r) == Start(r) \/ Return(r, 1) \/ CleanupSettled(r, 1) \/ RetireWork(r, 1) \/ Release(r)
HoldStep ==
    \/ Submit("left", "B") \/ Admit("left")
    \/ Phase("left") = "running" /\ (Submit("right", "A") \/ Submit("session", Context))
    \/ RejectHeld \/ Admit("right") \/ FinishPage("right")
    \/ Phase("right") = "done" /\ Phase("session") # "new" /\ FinishPage("left")
    \/ Admit("session")
HoldSpec == Init /\ [][HoldStep]_s /\ WF_s(HoldStep)
EarlierRelease == Phase("session") = "notStarted" /\ Phase("right") # "new" => Earlier("session", "right")
HoldResolved == <> (Phase("left") = "done" /\ Phase("session") \in {"running", "notStarted"})
===========================================================================
