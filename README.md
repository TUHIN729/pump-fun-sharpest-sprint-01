# Second-Wave Scalpel

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/TUHIN729/pump-fun-sharpest-sprint-01/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/TUHIN729/pump-fun-sharpest-sprint-01/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
![GitHub stars](https://img.shields.io/github/stars/TUHIN729/pump-fun-sharpest-sprint-01?style=flat)
![GitHub forks](https://img.shields.io/github/forks/TUHIN729/pump-fun-sharpest-sprint-01?style=flat)
![GitHub last commit](https://img.shields.io/github/last-commit/TUHIN729/pump-fun-sharpest-sprint-01?style=flat)
![GitHub repo size](https://img.shields.io/github/repo-size/TUHIN729/pump-fun-sharpest-sprint-01?style=flat)

A selective pump.fun paper-trading bot for the make.fun bounty
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
(harness `pumpfun-replay/v2`, 10 SOL paper portfolio).

## Strategy

Most launches die, and the first buyer wave is mostly noise. This bot waits
for a **second wave** before buying:

- many distinct buyers and buy trades, with sell volume clearly behind buy volume;
- no single wallet — creator included — dominating the flow;
- price already confirmed up from launch, but not yet parabolic or late;
- short-window momentum positive without a blow-off spike, and recent flow
  still buy-led;
- real reserve large enough that the 1%-of-reserve order cap allows a
  meaningful stake.

Exits are mechanical: a take-profit ladder, a trailing stop once in profit, a
hard stop-loss, stale-position and max-hold time exits, and flow-reversal /
reserve-drain exits. A tiny "probe" tier with relaxed-but-still-clean entry
rules exists only to satisfy the ≥20 distinct-coin round-trip guardrail in a
quiet window; probes are small and exit fast.

Deterministic: fixed thresholds, no clock, no randomness, no network — two
executions produce byte-identical action logs.

## Run

The grader runs `node main.ts` (Node 22) and speaks `agent-fun/replay/v2`
over stdin/stdout via the vendored shim in `vendor/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
