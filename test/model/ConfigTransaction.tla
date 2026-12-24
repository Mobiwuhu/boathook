---------------------- MODULE ConfigTransaction ----------------------
\* One writer owns the session. A peer can arrive before or after cancellation.
\* No fairness assumption on apply, persistence or rollback, even after timeout.
CONSTANT Fault
VARIABLES stage, cancelled, peer
vars == <<stage, cancelled, peer>>
Writing == stage \in {"apply", "persist", "rollback"}
Healthy == stage \in {"committed", "restored"}
Stalled == Writing /\ cancelled
Init == stage = "apply" /\ cancelled = FALSE /\ peer = "new"

Submit == /\ peer = "new"
          /\ peer' = IF Stalled /\ Fault # "late" THEN "refused" ELSE "waiting"
          /\ UNCHANGED <<stage, cancelled>>
Cancel == /\ Writing /\ ~cancelled /\ cancelled' = TRUE
          /\ peer' = IF peer = "waiting" /\ Fault # "queue" THEN "refused" ELSE peer
          /\ UNCHANGED stage
Reply == /\ Writing
         /\ CASE stage = "apply" -> stage' \in IF cancelled THEN {"rollback"} ELSE {"persist", "rollback"}
               [] stage = "persist" -> stage' \in {"committed", "rollback"}
               [] OTHER -> stage' \in {"restored", "failed"}
         /\ UNCHANGED <<cancelled, peer>>
Decide == /\ peer = "waiting" /\ ~Writing
          /\ peer' = IF Healthy THEN "running" ELSE "refused"
          /\ UNCHANGED <<stage, cancelled>>
UnsafeRelease == /\ Fault = "release" /\ Stalled /\ peer = "refused"
                 /\ peer' = "running" /\ UNCHANGED <<stage, cancelled>>
Next == Submit \/ Cancel \/ Reply \/ Decide \/ UnsafeRelease
Spec == Init /\ [][Next]_vars /\ WF_vars(Decide)
Confirmed == peer = "running" => Healthy
Responds == (cancelled /\ peer = "waiting") ~> (peer \in {"refused", "running"})
=====================================================================
