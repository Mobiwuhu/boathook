------------------------------- MODULE InputHolds -------------------------------
EXTENDS FiniteSets

CONSTANT Fault
Tabs == {"A", "B"}
Callers == {"left", "right"}
None == "none"
VARIABLE state

Empty == [owner |-> None, work |-> None, pressed |-> FALSE, phase |-> "free", open |-> TRUE]
Init == state = [tab |-> [p \in Tabs |-> Empty], stopping |-> FALSE, unauthorized |-> FALSE]
Tab(p) == state.tab[p]

Admit(p,c) ==
    /\ ~state.stopping /\ Tab(p).open /\ Tab(p).work = None
    /\ \/ Tab(p).phase = "free"
       \/ Tab(p).phase = "held" /\ (Tab(p).owner = c \/ Fault = "unowned")
       \/ Tab(p).phase = "fenced" /\ Fault = "reuse" /\ Tab(p).owner = c
    /\ state' = [state EXCEPT !.tab[p].work = c,
        !.unauthorized = @ \/ (Tab(p).owner # None /\ Tab(p).owner # c)]

Press(p,c) ==
    /\ Tab(p).work = c /\ Tab(p).phase = "free" /\ Tab(p).open /\ ~state.stopping
    /\ state' = [state EXCEPT !.tab[p].owner = c,
        !.tab[p].phase = "held", !.tab[p].pressed = TRUE]

Release(p,c) ==
    /\ Tab(p).work = c /\ Tab(p).owner = c /\ Tab(p).phase = "held"
    /\ state' = [state EXCEPT !.tab[p].owner = None,
        !.tab[p].phase = "free", !.tab[p].pressed = FALSE]

Finish(p) ==
    /\ Tab(p).work # None
    /\ state' = [state EXCEPT !.tab[p].work = None]

Revoke(p) ==
    /\ Tab(p).phase = "held"
    /\ state' = [state EXCEPT !.tab[p].phase = "retiring"]

Reclaim(p) ==
    /\ Tab(p).phase = "retiring" /\ Tab(p).work = None
    /\ state' = [state EXCEPT !.tab[p].owner = None,
        !.tab[p].phase = "free", !.tab[p].pressed = FALSE]

\* The host cannot verify release after a failed or timed-out cleanup.
FailedCleanup(p) ==
    /\ Tab(p).phase = "retiring" /\ Tab(p).work = None
    /\ state' = [state EXCEPT !.tab[p].phase = "fenced"]

\* The in-flight driver call may never finish. Expiring its local wait
\* cannot send a matching up or establish that the button is released.
ExpireDispatch(p) ==
    /\ Fault # "waitInput" /\ Tab(p).phase = "retiring" /\ Tab(p).work # None
    /\ state' = [state EXCEPT !.tab[p].phase = "fenced", !.tab[p].work = None]

Settle(p) == Reclaim(p) \/ FailedCleanup(p) \/ ExpireDispatch(p)

Close(p) ==
    /\ Tab(p).open
    /\ state' = [state EXCEPT !.tab[p] = [Empty EXCEPT !.open = FALSE]]

Stop ==
    /\ ~state.stopping
    /\ state' = [state EXCEPT !.stopping = TRUE,
        !.tab = [p \in Tabs |-> IF Tab(p).phase = "held"
                                   THEN [Tab(p) EXCEPT !.phase = "retiring"]
                                   ELSE Tab(p)]]

Next == Stop \/ \E p \in Tabs:
    Finish(p) \/ Revoke(p) \/ Settle(p) \/ Close(p)
    \/ \E c \in Callers: Admit(p,c) \/ Press(p,c) \/ Release(p,c)

Spec == Init /\ [][Next]_state /\ \A p \in Tabs: WF_state(Settle(p))

NoUnownedInput == ~state.unauthorized
NoDirtyTab == \A p \in Tabs: Tab(p).pressed => Tab(p).owner # None /\ Tab(p).open
ExpiredCannotAdmit == \A p \in Tabs: Tab(p).phase = "retiring" /\ Tab(p).work # None => Tab(p).owner = Tab(p).work
FencedCannotAdmit == \A p \in Tabs: Tab(p).phase = "fenced" => Tab(p).work = None
NoIndependentTab == ~(Tab("A").phase = "fenced" /\ Tab("B").work # None)
StopsSettled == state.stopping ~> \A p \in Tabs: ~Tab(p).pressed \/ Tab(p).phase = "fenced"
RevokedSettles == \A p \in Tabs: (Tab(p).phase = "retiring") ~> (Tab(p).phase # "retiring")
==================================================================================
