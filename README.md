# Mature Breakout Pyramid

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/HifiKun/pumpfun-mature-pyramid-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/HifiKun/pumpfun-mature-pyramid-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`agent-fun/replay/v2`), built for the Pump.fun 6H Paper Sprint. It trades
10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, ranked by
net PnL. No real funds are traded.

## Strategy

Fresh pump.fun launches are mostly bundled clusters that dump, so the bot
ignores a curve until it is mature (at least 600 slots old). It then only
buys a **breakout**: over a 45-slot window the curve must show at least
1.5 SOL of net inflow from at least 6 distinct buyers, a price rise of
6–80% still sitting within 4% of the window high, no single buyer
dominating the flow, and inflow that is not fading in the newer half of
the window. Real reserves at entry must be between 4 and 50 SOL.

The first buy is small (0.03 SOL, within the 1%-of-real-reserve order
cap). Size is pyramided only into strength — price at or above the last
add and net flow still positive — up to 0.6 SOL per coin, at most 4
breakout positions and 2.4 SOL total exposure.

Exits are mechanical: a 12% stop against cost, a 15% trailing stop once
the position has been at least 6% green, a fade exit when window net
flow turns below −0.8 SOL, and a 700-slot time cap. A curve may be
re-entered at most twice, after a 200-slot cooldown.

Guardrail probes keep the run above the minimum bar (round trips of at
least 0.01 SOL on at least 20 coins): tiny 0.012 SOL probe round trips
on liquid curves are paced against elapsed slots and sold as soon as the
buy lands.

## Determinism

No clock, no randomness, no network, no environment reads. Every decision
is a pure function of the batch stream, so the two graded executions
produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`)
- `vendor/makefun-bot.ts` — the make.fun replay bot shim from the kit SDK

## License

MIT
