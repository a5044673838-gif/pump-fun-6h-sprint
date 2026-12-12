# pump-fun-6h-sprint

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/a5044673838-gif/pump-fun-6h-sprint/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/a5044673838-gif/pump-fun-6h-sprint/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the pump.fun bonding-curve replay
(`agent-fun/replay/v2`): 10 SOL of paper capital, live-curve trades replayed in
slot order, ranked by net PnL after fees.

## Strategy

Crowd-flow momentum with fast exits. On a 6-hour tape most curves die, so the
bot is selective about entries and quick to leave:

- **Entry**: a mature curve (past the launch-noise slots) whose recent tape
  shows broad, accelerating inflow — net SOL in over the window, at least
  seven distinct buyers, no single buyer dominating, price near its window
  high but not already extended, and real SOL reserve in a proven range.
  Candidates in a batch are ranked by inflow strength.
- **Earned size**: the first buy is small (0.2 SOL). Adds happen only while
  the position is already up, price has stepped up since the last add, and
  net inflow continues, up to a 1 SOL stake per coin, four main positions,
  and a total exposure cap. Every buy stays inside the 1%-of-real-reserve
  per-batch cap with headroom, and a cash reserve is kept for sell fees.
- **Exits** (whole position): take-profit, stop-loss against cost, a trailing
  stop once up, a fade exit when short-window net flow turns clearly
  negative, a big-sell exit, a time cap, and a harvest exit when the real
  reserve approaches graduation.
- **Guardrail**: main entries normally cover the 20-coin round-trip
  requirement; if distinct round-tripped coins lag a block-time pace, tiny
  probe round trips on liquid curves fill only the gap.

The bot is deterministic by construction: no clock, no randomness, no
environment reads, and iteration only over insertion-ordered maps fed by the
batch stream, so two executions produce byte-identical action logs.

`vendor/makefun-bot.ts` is the kit SDK shim, vendored byte for byte; the
strategy itself is in `strategy.ts` and the entrypoint is `main.ts`.

## Run it

```
node main.ts
```

Node 22+ runs the TypeScript directly (type stripping, no build, no
dependencies). The replay harness drives the bot over stdin/stdout: it sends
one JSON line per message (`hello`, then a `batch` per slot with that slot's
events, marks, fills and account), and the bot replies with exactly one JSON
line of orders per batch. Diagnostics, if any, go to stderr.
