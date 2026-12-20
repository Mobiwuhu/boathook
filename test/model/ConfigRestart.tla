---------------------- MODULE ConfigRestart ----------------------
\* One running session. Each bit is a setting. idle means 10m (absent = 5m),
\* args means an extra Chrome flag, a plugin bit means that ID is enabled.
\* Pinning both plugin IDs off covers plugins: [] for this finite universe.
CONSTANT Fault
Keys == {"args", "idle", "timing", "headers"}
Initial == {"timing"}
VARIABLES g, saved, contract
vars == <<g, saved, contract>>
Init == /\ g = Initial /\ saved = [on |-> Initial, pins |-> {}]
        /\ contract = [atBoot |-> Initial, args |-> FALSE, explicit |-> {}, pins |-> {}]

EditGlobal == /\ g' \in SUBSET Keys /\ g' # g
              /\ UNCHANGED <<saved, contract>>
\* Implementation choices. A fresh --config discards the previous choices.
Select(pins, on, keep) == [pins |-> pins, on |-> (on \cap keep) \cup (g \ keep)]
Replace ==
    /\ UNCHANGED g
    /\ \E p \in SUBSET Keys: \E v \in SUBSET p:
        LET left == IF Fault = "merge" THEN saved.pins \ p ELSE {} IN
        /\ saved' = Select(p \cup left, v \cup (saved.on \cap left), p \cup left)
        /\ contract' = [atBoot |-> g, pins |-> p, explicit |-> v,
                         args |-> "args" \in (IF "args" \in p THEN v ELSE g)]
Refresh(x) == Select(x.pins, x.on, x.pins \cup (IF Fault = "resample" THEN {} ELSE {"args"}))
Reopen == /\ UNCHANGED g
          /\ saved' = Refresh(saved)
          /\ contract' = [contract EXCEPT !.atBoot = g]
\* A successful disable of an active plugin leads to a real daemon restart.
DisableTiming ==
    /\ "timing" \in saved.on /\ UNCHANGED g
    /\ LET change == [on |-> saved.on \ {"timing"}, pins |-> saved.pins \cup {"timing"}] IN
       saved' = IF Fault = "stale" THEN change ELSE Refresh(change)
    /\ contract' = [contract EXCEPT !.atBoot = g, !.pins = @ \cup {"timing"},
                                     !.explicit = @ \ {"timing"}]
Next == EditGlobal \/ Replace \/ Reopen \/ DisableTiming
Spec == Init /\ [][Next]_vars

\* The oracle records user intent and the last startup input, independent of Select.
Explicit == /\ saved.pins = contract.pins
            /\ (saved.on \cap contract.pins) = contract.explicit
Snapshot == ("args" \in saved.on) = contract.args
Follow == \A k \in {"idle", "timing", "headers"} \ contract.pins:
            (k \in saved.on) = (k \in contract.atBoot)
=================================================================
