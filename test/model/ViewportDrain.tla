--------------------------- MODULE ViewportDrain ---------------------------
EXTENDS SessionControl

\* Reuse the real admission and retirement rules from the session model.
\* A issues a viewport write, B requests an ordinary read while it is pending.
\* We stop at B's admission. Neither queue expiry nor closing Chrome counts as
\* recovery. No fairness assumption is made about replies from the renderer.
Viewport == "left"
Peer == "right"
Reservation == IF Fault \in {"legacy", "exclusive"} THEN Context ELSE "A"
InFlight == Call(Viewport, 1).phase = "dispatched"

Prepare ==
    \/ Submit(Viewport, Reservation)
    \/ Admit(Viewport)
    \/ BeginWork(Viewport, "A")
    \/ BeginPageUse(Viewport, Viewport, 1, "A", 1)
    \/ Dispatch(Viewport, 1)
    \/ InFlight /\ Submit(Peer, "B")
    \/ Admit(Peer)
    \/ InFlight /\ Phase(Peer) # "new" /\ CancelExecution(Viewport)

\* The forward call can stop waiting locally. Returning from that part of the
\* handler starts a separate rollback, which can itself lose a CDP or DOM reply.
FinishWrite == Phase(Viewport) = "draining" /\ CallSettled(Viewport, 1, 1)
BeginRollback == NoLiveCalls(Viewport) /\ Phase(Viewport) = "draining" /\ Return(Viewport, 1)
FinishRollback == Work(Viewport).returned /\ CleanupSettled(Viewport, 1)
LocalProgress ==
    \/ Prepare
    \/ Fault \notin {"legacy", "waitWrite"} /\ FinishWrite
    \/ BeginRollback
    \/ Fault \notin {"legacy", "waitRollback"} /\ FinishRollback
    \/ RetireWork(Viewport, 1)
    \/ Release(Viewport)

RendererReply == FinishWrite \/ FinishRollback
ViewportSpec == Init /\ [][LocalProgress \/ RendererReply]_s /\ WF_s(LocalProgress)
Independent == Phase(Peer) = "queued" => Eligible(Peer)
Recovers == (Phase(Viewport) = "draining") ~> (Phase(Viewport) = "done" /\ Phase(Peer) = "running")
===========================================================================
