--------------------------- MODULE BoundedDrain ---------------------------
EXTENDS SessionControl

\* Model ordinary browser and plugin waits. The remote peer may never
\* answer. Calls here represent the local right to wait and dispatch,
\* not a guarantee that an external action has stopped. Input cleanup
\* and explicit shutdown have their own models.
Abandon(r) ==
    /\ Phase(r) = "draining" /\ HasWork(r)
    /\ (~Work(r).returned \/ ~Work(r).cleaned \/ ~NoLiveCalls(r))
    /\ Fault # "unbounded"
    /\ s' = [s EXCEPT !.request[r].work.returned = TRUE,
                      !.request[r].work.cleaned = TRUE,
                      !.request[r].work.calls = [i \in Slots |->
                          IF Call(r,i).phase \in UsesInFlight
                          THEN [Call(r,i) EXCEPT !.phase = "done"] ELSE Call(r,i)]]

Local ==
    \/ \E r \in Requests: Expire(r) \/ Admit(r) \/ ExecutionTimeout(r) \/ Start(r) \/ Release(r) \/ Abandon(r)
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
===========================================================================
