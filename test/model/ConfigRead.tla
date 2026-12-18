----------------------- MODULE ConfigRead -----------------------
EXTENDS Naturals
\* One running session, two successive headers edits and one config inspect.
\* Revision 1 pins the ID. Revision 2 changes an option on that same ID.
CONSTANT Fault
VARIABLES disk, applied, captured, runtime, reply
vars == <<disk, applied, captured, runtime, reply>>
View(n) == [revision |-> n, overrides |-> IF n = 0 THEN {} ELSE {"headers"}]
Pending == [revision |-> 3, overrides |-> {}]
Busy == [revision |-> 4, overrides |-> {}]
Init == /\ disk = View(0) /\ applied = disk
        /\ captured = Pending /\ runtime = Pending /\ reply = Pending

ReadRecord == /\ captured = Pending
              /\ captured' = disk
              /\ UNCHANGED <<disk, applied, runtime, reply>>
Persist == /\ disk = applied /\ disk.revision < 2
           /\ disk' = View(disk.revision + 1)
           /\ UNCHANGED <<applied, captured, runtime, reply>>
Publish == /\ disk # applied
           /\ applied' = disk
           /\ UNCHANGED <<disk, captured, runtime, reply>>
\* Even with serialized daemon operations the independent file read can be stale.
ReadDaemon == /\ captured # Pending /\ runtime = Pending /\ disk = applied
              /\ runtime' = applied
              /\ reply' = IF Fault # "split" /\ captured.revision # applied.revision
                          THEN Pending ELSE [applied EXCEPT !.overrides = captured.overrides]
              /\ UNCHANGED <<disk, applied, captured>>
Retry == /\ runtime # Pending /\ reply = Pending
         /\ reply' = IF disk.revision = runtime.revision
                     THEN [runtime EXCEPT !.overrides = disk.overrides] ELSE Busy
         /\ UNCHANGED <<disk, applied, captured, runtime>>
Next == ReadRecord \/ Persist \/ Publish \/ ReadDaemon \/ Retry
Spec == Init /\ [][Next]_vars /\ WF_vars(Next)
OneRevision == reply = Pending \/ reply = runtime \/ reply = Busy
BusyOnlyOnConflict == reply = Busy => (captured = View(0) /\ runtime = View(1) /\ disk = View(2))
Finishes == <>(reply # Pending /\ applied = View(2))
=================================================================
