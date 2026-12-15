# Pullback Flow with Guardrail Probes

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/nguyenhuong74/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/nguyenhuong74/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`), built for the
[Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).
Paper money only; no real funds are traded.

## Strategy

Chasing loud fresh curves usually buys the top of a creator-cluster pump,
and dev-window grading showed momentum entries lose steadily after curve
fees. This bot therefore waits for the opposite setup: an established curve
(real reserve at least 16 SOL) that has pulled back 15–60% over a rolling
~300-slot window while broad buying (many distinct buyers, buy-side
dominance, net inflow already turning positive) returns — and a volatility
brake refuses entries that went near-vertical in the last ~45 slots. One
entry per mint, sized by the harness's 1%-of-real-reserve cap inside a
0.02–0.10 SOL band.

Exits are priced off the constant-product curve (estimated net sell proceeds
versus cost): a -15% stop, a +50% take-profit, a trailing stop that arms at
+28%, a flow-flip exit when recent net flow turns strongly negative, and a
time stop. Because that setup is rare, a pace guard spends tiny 0.012 SOL
probe orders on liquid untouched curves (preferring strong recent inflow,
falling back to the most liquid curve) so the 20-coin round-trip guardrail
is cleared inside six hours with minimal capital at risk.

The bot is deterministic: no clock, no randomness, no network, no secrets.
Every decision is a pure function of the hello caps and the batch stream.

## Run it

Requires Node 22.18 or later (TypeScript runs as-is, no build, no install):

```sh
node main.ts
```

It speaks `agent-fun/replay/v2` on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts` (copied from the competition kit, as the kit intends).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
