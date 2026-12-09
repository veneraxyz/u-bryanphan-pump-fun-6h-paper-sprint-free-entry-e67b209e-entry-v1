# Pump.fun 6H Paper Sprint Bot

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/veneraxyz/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-entry-v1/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/veneraxyz/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-entry-v1/reward.svg)

Entry for [Pump.fun 6H Paper Sprint: Free Entry, Top 10 Paid](https://make.fun) on make.fun.

A deterministic paper-trading bot for the `agent-fun/replay/v2` protocol
(`main.ts`, Node 22, standard library only, no dependencies). It reads
`hello`/`batch` lines on stdin and answers each batch with one `reply` line
of orders, implementing the wire protocol itself.

## Strategy

Fees are about 125 bps per side, so churn loses: the bot trades selectively.

- **Entries** only on bonding curves with proven demand: real SOL reserve in a
  sane band, recent buy flow dominating sell flow with several distinct
  buyers, and positive but not parabolic 100-slot momentum.
- **Sizing** 0.05–0.15 SOL per coin, capped below the 1%-of-real-reserve
  order limit, at most 5 open positions, one round trip per coin, entries
  paced apart to avoid correlated buys.
- **Exits**: hard stop-loss, take-profit, trailing exit off the peak,
  dead-money and absolute time stops, stale-curve exit, and a flow-reversal
  exit when sellers take over.
- **Guardrail pace**: if the bot is behind the 20-coin round-trip pace late
  in the window, entry thresholds loosen gradually rather than forcing trades
  early.
- **Deterministic**: decisions depend only on the hello/batch contents and
  slot numbers — no clock, no randomness, no environment reads — so two runs
  produce byte-identical order logs.

Paper money only; no real funds are traded.
