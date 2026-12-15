----------------------------- MODULE SessionControl -----------------------------
EXTENDS Naturals, FiniteSets, Sequences

CONSTANT Scenario, Fault

None == "none"
Context == "context"
Selected == "selected"
Pages == IF Scenario = "names" THEN {"A", "C"} ELSE {"A", "B"}
InitialPages == IF Scenario = "names" THEN {"A"} ELSE Pages
TabNames == {"codem", "wbs", "chat"}
Requests == CASE Scenario = "observe" -> {"left", "right"}
              [] Scenario \in {"wait", "effects"} -> {"flow", "left"}
              [] OTHER -> {"flow", "left", "right"}
Slots == IF Scenario = "effects" THEN 1..2 ELSE {1}
DialogNumbers == 1..2
UsesInFlight == {"preparing", "dispatched", "settling"}
Terminals == {"done", "notStarted", "pageGone", "nameNotFound"}
Phases == {"new", "queued", "running", "draining"} \union Terminals
Observes(r) == Scenario = "observe" /\ r = "left"
MaxSteps(r) == IF r = "flow" \/ Observes(r) THEN 2 ELSE 1
Covers(held, used) == held = Context \/ held = used
Conflicts(a, b) == Covers(a, b) \/ Covers(b, a)

VARIABLE s

EmptyWork(number) == [number |-> number, resource |-> None, returned |-> FALSE,
                      calls |-> [slot \in Slots |-> [page |-> None, phase |-> None]],
                      cleaned |-> FALSE]
EmptyWait == [owner |-> None, work |-> 0, phase |-> None]
RequestState == [phase |-> "new", target |-> None, alias |-> None,
                 held |-> None, work |-> EmptyWork(0)]

Init ==
    s = [order |-> <<>>, overdue |-> {}, open |-> InitialPages, created |-> InitialPages,
         shutdown |-> "open", selected |-> "A",
         names |-> [p \in Pages |-> CASE p = "A" -> "codem" [] p = "B" -> "wbs" [] OTHER -> None],
         request |-> [r \in Requests |-> RequestState],
         seen |-> [p \in Pages |-> 0],
         wait |-> [p \in Pages |-> [number \in DialogNumbers |-> EmptyWait]],
         unauthorized |-> FALSE, detached |-> None]

Phase(r) == s.request[r].phase
Held(r) == s.request[r].held
Work(r) == s.request[r].work
Call(r, slot) == Work(r).calls[slot]
Active == {r \in Requests: Phase(r) \in {"running", "draining"}}
Queued == {r \in Requests: Phase(r) = "queued"}
HasWork(r) == Work(r).resource # None
UsesPage(r, p) == \E slot \in Slots: Call(r, slot).page = p /\ Call(r, slot).phase \in UsesInFlight
Position(r) == CHOOSE i \in 1..Len(s.order): s.order[i] = r
Earlier(q, r) == Position(q) < Position(r)
HasWait(p, phase) == \E number \in DialogNumbers: s.wait[p][number].phase = phase
PageWaits(p) == \E number \in DialogNumbers: s.wait[p][number].phase # None
Named(name) == {p \in s.open : s.names[p] = name}
Resolve(selector) ==
    IF selector \in TabNames
    THEN IF Named(selector) = {} THEN None ELSE CHOOSE p \in Named(selector): TRUE
    ELSE selector
Selectors(r) ==
    CASE r = "flow" -> {Context}
      [] Scenario = "names" -> IF r = "left" THEN {"codem"} ELSE {"codem", "chat"}
      [] r = "left" -> IF Scenario = "queue" THEN {Selected, "codem"} ELSE {Selected}
      [] OTHER -> {"A", "wbs"}
PinnedTarget(r) == IF s.request[r].target = Selected THEN s.selected ELSE s.request[r].target
Target(r) ==
    LET alias == s.request[r].alias IN
    IF Fault = "rebindName" /\ alias \in TabNames /\ PinnedTarget(r) \notin s.open /\ Named(alias) # {}
    THEN Resolve(alias)
    ELSE PinnedTarget(r)
\* A successful action on A can read B after retiring its original calls.
\* Only that read borrows B. The source selection is never rebound.
Reading(r) == Observes(r) /\ Work(r).number = 2 /\ Work(r).resource = "B"
Occupied(r, p) == Conflicts(Held(r), p) \/ (Reading(r) /\ Conflicts("B", p))
Eligible(r) ==
    /\ s.shutdown = "open"
    /\ r \in Queued \ s.overdue
    /\ \A q \in Queued \ s.overdue:
           Earlier(q, r) => ~Conflicts(Target(q), Target(r))
    /\ \A q \in Active: ~Occupied(q, Target(r))
    /\ \A p \in Pages: Covers(Target(r), p) => ~HasWait(p, "idleAnswering")

Submit(r, selector) ==
    /\ Phase(r) = "new"
    /\ LET target == Resolve(selector) IN
       s' = [s EXCEPT !.order = Append(@, r),
                      !.request[r].target = target,
                      !.request[r].alias = IF Fault = "rebindName" THEN selector ELSE None,
                      !.request[r].phase = CASE s.shutdown # "open" -> "notStarted"
                                            [] target = None -> "nameNotFound"
                                            [] OTHER -> "queued"]
QueueClock(r) ==
    /\ r \in Queued \ s.overdue
    /\ s' = [s EXCEPT !.overdue = @ \union {r}]
Expire(r) ==
    /\ r \in Queued \cap s.overdue
    /\ s' = [s EXCEPT !.request[r].phase = "notStarted"]
Admit(r) ==
    /\ Eligible(r)
    /\ LET target == Target(r) IN
       IF target \in s.open \union {Context}
       THEN s' = [s EXCEPT !.request[r].phase = "running", !.request[r].held = target]
       ELSE s' = [s EXCEPT !.request[r].phase = "pageGone"]
BetweenSteps(r) ==
    /\ Phase(r) = "running"
    /\ Held(r) = Context
    /\ ~HasWork(r)
Select(r, p) ==
    /\ BetweenSteps(r)
    /\ p \in s.open
    /\ s.selected # p
    /\ s' = [s EXCEPT !.selected = p]
Rename(r) ==
    /\ Scenario = "names"
    /\ BetweenSteps(r)
    /\ "A" \in s.open
    /\ s.names["A"] = "codem"
    /\ Named("chat") = {}
    /\ s' = [s EXCEPT !.names["A"] = "chat"]
Open(r) ==
    /\ Scenario = "names"
    /\ BetweenSteps(r)
    /\ "C" \notin s.created
    /\ Named("codem") = {} \/ Fault = "duplicateName"
    /\ s' = [s EXCEPT !.created = @ \union {"C"}, !.open = @ \union {"C"},
                      !.names["C"] = "codem", !.selected = "C"]
Claim(wait, r, number) ==
    IF wait.phase = "waiting" /\ wait.owner = None
    THEN [wait EXCEPT !.owner = r, !.work = number]
    ELSE wait

BeginWork(r, resource) ==
    /\ Phase(r) = "running"
    /\ ~HasWork(r)
    /\ Work(r).number < MaxSteps(r)
    /\ resource \in s.open \union {Context}
    /\ IF Observes(r) /\ Work(r).number = 1
       THEN /\ resource = "B"
            /\ Fault = "unsafeRead" \/ (\A q \in Active: ~Occupied(q, "B"))
       ELSE Covers(Held(r), resource)
    /\ LET number == Work(r).number + 1 IN
       s' = [s EXCEPT !.request[r].work = [EmptyWork(number) EXCEPT !.resource = resource],
                     !.wait = IF Fault = "eagerContext" /\ resource = Context
                              THEN [p \in Pages |-> [d \in DialogNumbers |-> Claim(s.wait[p][d], r, number)]]
                              ELSE @]

Start(r) ==
    IF Held(r) = Context
    THEN \E selector \in TabNames \union Pages \union {Selected, Context}:
        BeginWork(r, IF selector = Selected THEN s.selected ELSE Resolve(selector))
    ELSE IF Observes(r) /\ Work(r).number = 1 THEN BeginWork(r, "B")
         ELSE BeginWork(r, Held(r))

Authorized(caller, owner, number, p) ==
    /\ caller = owner
    /\ Phase(owner) = "running"
    /\ HasWork(owner)
    /\ Work(owner).number = number
    /\ ~Work(owner).returned
    /\ ~Work(owner).cleaned
    /\ p \in s.open
    /\ Covers(Work(owner).resource, p)

BeginPageUse(caller, owner, number, p, slot) ==
    /\ Authorized(caller, owner, number, p)
    /\ Call(owner, slot).page = None
    /\ s' = [s EXCEPT !.request[owner].work.calls[slot] = [page |-> p, phase |-> "preparing"],
                     !.wait[p] = [d \in DialogNumbers |-> Claim(s.wait[p][d], owner, number)]]

Dispatch(r, slot) ==
    /\ Phase(r) = "running"
    /\ Call(r, slot).phase = "preparing"
    /\ LET p == Call(r, slot).page IN p \in s.open /\ ~PageWaits(p)
    /\ s' = [s EXCEPT !.request[r].work.calls[slot].phase = "dispatched"]

RawDispatch(caller, owner, p) ==
    /\ Fault = "crossPage"
    /\ caller \in Active /\ owner \in Active
    /\ caller # owner
    /\ Held(owner) = p /\ HasWork(owner) /\ HasWork(caller)
    /\ s' = [s EXCEPT !.unauthorized = ~Authorized(caller, owner, Work(owner).number, p)]

DetachedDispatch(r, p) ==
    /\ Fault = "detached"
    /\ s.detached = None
    /\ Authorized(r, r, Work(r).number, p)
    /\ s' = [s EXCEPT !.detached = r]

Return(r, number) ==
    /\ r \in Active
    /\ HasWork(r)
    /\ Work(r).number = number
    /\ ~Work(r).returned
    /\ s' = [s EXCEPT !.request[r].work.returned = TRUE]
OwnedWaits(r) == {p \in Pages: \E d \in DialogNumbers: s.wait[p][d].owner = r}
CallSettled(r, number, slot) ==
    /\ HasWork(r)
    /\ Work(r).number = number
    /\ Call(r, slot).phase = "dispatched"
    /\ s' = [s EXCEPT !.request[r].work.calls[slot].phase =
                   IF Call(r, slot).page \in OwnedWaits(r) THEN "settling" ELSE "done"]
FinishPageUse(r, slot) ==
    /\ LET call == Call(r, slot) IN
       /\ call.page \notin OwnedWaits(r)
       /\ \/ call.phase = "settling"
          \/ call.phase = "preparing" /\ (Phase(r) = "draining" \/ call.page \notin s.open)
    /\ s' = [s EXCEPT !.request[r].work.calls[slot].phase = "done"]
NoLiveCalls(r) == \A slot \in Slots: Call(r, slot).phase \notin UsesInFlight
CleanupSettled(r, number) ==
    /\ r \in Active
    /\ HasWork(r)
    /\ Work(r).number = number
    /\ ~Work(r).cleaned
    /\ s' = [s EXCEPT !.request[r].work.cleaned = TRUE]
RetireWork(r, number) ==
    /\ HasWork(r)
    /\ Work(r).number = number
    /\ Work(r).returned
    /\ NoLiveCalls(r)
    /\ Work(r).cleaned
    /\ OwnedWaits(r) = {}
    /\ s' = [s EXCEPT !.request[r].work = EmptyWork(number)]
Release(r) ==
    /\ r \in Active
    /\ ~HasWork(r)
    /\ \/ Phase(r) = "draining" \/ Work(r).number = MaxSteps(r)
       \/ Observes(r) /\ Work(r).number = 1 /\ (\E q \in Active: Occupied(q, "B"))
    /\ s' = [s EXCEPT !.request[r].phase = "done", !.request[r].held = None]
ExecutionTimeout(r) ==
    /\ Phase(r) = "running"
    /\ s' = [s EXCEPT !.request[r].phase = "draining"]

WorkingOn(p) == {r \in Active: UsesPage(r, p)}
DialogOpened(p) ==
    /\ Scenario = "wait"
    /\ p \in s.open
    /\ ~HasWait(p, "waiting")
    /\ s.seen[p] < Cardinality(DialogNumbers)
    /\ LET owners == WorkingOn(p)
           owner == IF owners = {} THEN None ELSE CHOOSE r \in owners: TRUE
           work == IF owner = None THEN 0 ELSE Work(owner).number
           number == s.seen[p] + 1
       IN s' = [s EXCEPT !.seen[p] = number,
                         !.wait[p][number] = [phase |-> "waiting", owner |-> owner, work |-> work]]
Reply(p, number) ==
    /\ s.wait[p][number].phase = "waiting"
    /\ LET owner == s.wait[p][number].owner IN
       IF owner # None
       THEN s' = [s EXCEPT !.wait[p][number].phase = "answering"]
       ELSE /\ s.shutdown = "open"
            /\ ~HasWait(p, "idleAnswering")
            /\ \A r \in Active: ~Covers(Held(r), p)
            /\ \A r \in Queued \ s.overdue: ~Covers(Target(r), p)
            /\ s' = [s EXCEPT !.wait[p][number].phase = "idleAnswering"]
DialogSettled(p, number) ==
    /\ s.wait[p][number].phase \in {"answering", "idleAnswering"}
    /\ s' = [s EXCEPT !.wait[p][number] = EmptyWait]

DismissOnTimeout(p, number) ==
    /\ s.wait[p][number].owner \in Active
    /\ Phase(s.wait[p][number].owner) = "draining"
    /\ Reply(p, number)

Close(p) ==
    /\ Scenario \in {"wait", "names"}
    /\ p \in s.open
    /\ LET open == s.open \ {p}
           selected == IF open = {} THEN None ELSE CHOOSE q \in open: TRUE
       IN s' = [s EXCEPT !.open = open,
                         !.names[p] = None,
                         !.wait[p] = [number \in DialogNumbers |-> EmptyWait],
                         !.selected = IF @ = p THEN selected ELSE @,
                         !.request = [r \in Requests |->
                             IF r \in Active /\ Held(r) = p
                             THEN [s.request[r] EXCEPT !.phase = "draining"]
                             ELSE s.request[r]]]
DriverFailed ==
    /\ Scenario = "wait"
    /\ s.shutdown = "open"
    /\ s' = [s EXCEPT !.shutdown = "closing",
                      !.request = [r \in Requests |->
                          CASE r \in Active -> [s.request[r] EXCEPT !.phase = "draining"]
                            [] r \in Queued -> [s.request[r] EXCEPT !.phase = "notStarted"]
                            [] OTHER -> s.request[r]]]
ContextClosed ==
    /\ s.shutdown = "closing"
    /\ s' = [s EXCEPT !.shutdown = "closed", !.open = {}, !.detached = None,
                      !.selected = None, !.names = [p \in Pages |-> None],
                      !.wait = [p \in Pages |-> [number \in DialogNumbers |-> EmptyWait]],
                      !.request = [r \in Requests |->
                          IF r \in Active THEN [s.request[r] EXCEPT !.phase = "done", !.held = None,
                                                    !.work = EmptyWork(Work(r).number)]
                          ELSE s.request[r]]]

Service ==
    \/ \E r \in Requests: Expire(r) \/ Admit(r) \/ Release(r) \/ ExecutionTimeout(r)
    \/ \E r \in Requests: \E k \in 1..MaxSteps(r):
          Return(r, k) \/ CleanupSettled(r, k) \/ RetireWork(r, k)
          \/ (\E slot \in Slots: CallSettled(r, k, slot))
    \/ \E r \in Requests, slot \in Slots: FinishPageUse(r, slot)
    \/ \E r \in Requests: Start(r)
    \/ \E p \in Pages, k \in DialogNumbers: DismissOnTimeout(p, k) \/ DialogSettled(p, k)
    \/ ContextClosed
Idle == Active = {} /\ Queued = {} /\ UNCHANGED s
Next ==
    \/ Service
    \/ \E r \in Requests: \E selector \in Selectors(r): Submit(r, selector)
    \/ \E r \in Requests: QueueClock(r) \/ Rename(r) \/ Open(r)
    \/ \E p \in Pages, k \in DialogNumbers: Reply(p, k)
    \/ \E r \in Requests, p \in Pages: Select(r, p)
    \/ \E r, owner \in Requests, p \in Pages, slot \in Slots:
          \E k \in 1..MaxSteps(owner): BeginPageUse(r, owner, k, p, slot)
    \/ \E r \in Requests, slot \in Slots: Dispatch(r, slot)
    \/ \E r, owner \in Requests, p \in Pages: RawDispatch(r, owner, p)
    \/ \E r \in Requests, p \in Pages: DetachedDispatch(r, p)
    \/ \E p \in Pages: DialogOpened(p) \/ Close(p)
    \/ DriverFailed
    \/ Idle

Spec == Init /\ [][Next]_s /\ WF_s(Service)

TypeOK ==
    /\ s.open \subseteq s.created
    /\ s.created \subseteq Pages
    /\ s.overdue \subseteq Requests
    /\ s.shutdown \in {"open", "closing", "closed"}
    /\ s.names \in [Pages -> TabNames \union {None}]
    /\ s.selected \in Pages \union {None}
    /\ Len(s.order) = Cardinality({s.order[i]: i \in 1..Len(s.order)})
    /\ \A r \in Requests:
           /\ Phase(r) \in Phases
           /\ Held(r) \in Pages \union {Context, None}
           /\ s.request[r].target \in Pages \union {Context, Selected, None}
           /\ Work(r).number \in 0..MaxSteps(r)
           /\ Work(r).resource \in Pages \union {Context, None}
           /\ Work(r).calls \in [Slots -> [page: Pages \union {None}, phase: UsesInFlight \union {None, "done"}]]
           /\ \A slot \in Slots: (Call(r, slot).page = None) <=> (Call(r, slot).phase = None)
    /\ s.seen \in [Pages -> 0..2]
    /\ \A p \in Pages, number \in DialogNumbers:
           s.wait[p][number].phase \in {None, "waiting", "answering", "idleAnswering"}
Exclusive == \A r, q \in Active: r # q => ~Occupied(r, Held(q))
QueueDeadline == \A r \in Active: r \notin s.overdue
QueueBarrier == \A r \in Active, q \in Queued \ s.overdue: Earlier(q, r) => Target(q) # Context
TabRegistry ==
    /\ IF s.open = {} THEN s.selected = None ELSE s.selected \in s.open
    /\ \A p \in Pages \ s.open: s.names[p] = None
UniqueTabNames == \A name \in TabNames: Cardinality(Named(name)) <= 1
PinnedActive == \A r \in Active:
    s.request[r].target # Selected => Held(r) = s.request[r].target
WorkCoverage == \A r \in Requests:
    /\ HasWork(r) => r \in Active /\ (Covers(Held(r), Work(r).resource) \/ Reading(r))
    /\ \A slot \in Slots: Call(r, slot).phase \in UsesInFlight =>
        /\ HasWork(r)
        /\ Covers(Work(r).resource, Call(r, slot).page)
WaitCoverage == \A p \in Pages, number \in DialogNumbers:
    LET wait == s.wait[p][number] IN
    /\ wait.phase # None => p \in s.open
    /\ wait.owner # None =>
           /\ wait.owner \in Active
           /\ HasWork(wait.owner)
           /\ Work(wait.owner).number = wait.work
           /\ UsesPage(wait.owner, p)
    /\ wait.phase = "idleAnswering" => \A r \in Active: ~Covers(Held(r), p)
NoUnownedDispatch == ~s.unauthorized
NoOrphanedCall == s.detached = None \/ (s.detached \in Active /\ HasWork(s.detached))
HasDispatchedCall(r) == \E slot \in Slots: Call(r, slot).phase = "dispatched"
NoParallelCalls == \A r, q \in Active: r # q => ~(HasDispatchedCall(r) /\ HasDispatchedCall(q))
NoFlowReplyOnB ==
    ~( /\ Held("flow") = Context
       /\ "left" \in Queued /\ Target("left") = "A"
       /\ \E slot \in Slots: Call("flow", slot) = [page |-> "B", phase |-> "preparing"]
       /\ \E d \in DialogNumbers: s.wait["B"][d].phase = "answering" /\ s.wait["B"][d].owner = "flow")
FencedShutdown ==
    /\ s.shutdown # "open" => Queued = {} /\ \A r \in Active: Phase(r) = "draining"
    /\ s.shutdown = "closed" => Active = {} /\ s.open = {}
Termination == \A r \in Requests: (r \in Queued \union Active) ~> (Phase(r) \in Terminals)

StableDestination == [][\A r \in Queued:
    /\ Phase(r)' = "running" => Held(r)' = PinnedTarget(r)
    /\ Phase(r)' = "pageGone" => PinnedTarget(r) \notin s.open \union {Context}]_s

StableIdentity == [][
    /\ s.created \subseteq s'.created
    /\ (s'.open \ s.open) \cap s.created = {}
    /\ \A r \in Requests: Phase(r) # "new" => s'.request[r].target = s.request[r].target]_s

ExplicitSelection == [][s'.selected # s.selected =>
    (\E r \in Active: Select(r, s'.selected) \/ Open(r)) \/
    (\E p \in s.open: Close(p)) \/ ContextClosed]_s

SameTabFIFO == [][\A r \in Queued:
    Phase(r)' = "running" =>
        \A q \in Queued \ s.overdue:
            Earlier(q, r) => ~Conflicts(PinnedTarget(q), Held(r)')]_s

SafeRelease == [][\A r \in Active:
    r \notin Active' => ~HasWork(r) \/ s'.shutdown = "closed"]_s
SafeRetirement == [][\A r \in Active:
    HasWork(r) /\ ~HasWork(r)' =>
        s'.shutdown = "closed" \/
        (Work(r).returned /\ NoLiveCalls(r) /\ Work(r).cleaned /\ OwnedWaits(r) = {})]_s

NoReplacedWait == [][\A p \in Pages, d \in DialogNumbers:
    s'.seen[p] > s.seen[p] /\ d <= s.seen[p] => s'.wait[p][d] = s.wait[p][d]]_s

=============================================================================
