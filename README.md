[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Kkajasd/pump-sprint-20261215/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Kkajasd/pump-sprint-20261215/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

# Pump.fun 6H Paper Sprint (Dec 15)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital). Self-contained
`main.ts`, Node stdlib only, speaking `agent-fun/replay/v2` on stdin/stdout:
a hello, then one batch per slot, one reply of orders per batch. No clock, no
randomness, fixed scan order, so the two grading runs agree byte for byte.

Strategy — buy the second dip, never the launch. A coin must already have
survived: a real SOL reserve in a solid band, dozens of trades, a broad set of
distinct buyers, and a price pulled back to 28–45% of its peak print. Entry
additionally needs fresh buy volume visibly returning (at least 70% of recent
traded SOL on the buy side, at least 1 SOL of it). Qualifying coins are taken
as they print, one shot per coin, sized under the per-reply reserve cap up to
0.15 SOL. Exits are
mechanical: bank half at +35%, trail the rest off its best mark, hard-stop
losers, and leave coins that go quiet — turnover that also serves the
20-coin round-trip guardrail, with a late-window lower bar at smaller stake
if the count runs short.
