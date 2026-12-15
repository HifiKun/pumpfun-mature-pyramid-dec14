# Mature Breakout Pyramid

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(`agent-fun/replay/v2`), built for the Pump.fun 6H Paper Sprint. It trades
10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, ranked by
net PnL. No real funds are traded.

## Strategy

Fresh pump.fun launches are mostly bundled clusters that dump, so the bot
ignores a curve until it is mature (at least 350 slots old). It then only
buys a **breakout**: over a 45-slot window the curve must show at least
0.9 SOL of net inflow from at least 4 distinct buyers, a price rise of
6–120% still sitting within 4% of the window high, no single buyer
dominating the flow, and inflow that is not fading in the newer half of
the window. Real reserves at entry must be between 2.5 and 70 SOL.

The first buy is small (0.05 SOL, within the 1%-of-real-reserve order
cap). Size is pyramided only into strength — price at or above the last
add and net flow still positive — up to 1.8 SOL per coin, at most 4
breakout positions and 5 SOL total exposure.

Exits are mechanical: an 18% stop against cost, a 26% trailing stop once
the position has been at least 10% green, a fade exit when window net
flow turns below −1.5 SOL, and a 1400-slot time cap. A curve may be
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
