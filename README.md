# pumpfun-breakout

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/2ez4riz/pumpfun-paper-bot-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/2ez4riz/pumpfun-paper-bot-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), entered in the
[Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8).
It trades 10 SOL of paper money on a live 6-hour replay of pump.fun
bonding-curve events. Paper money only; no real funds are traded.

## Strategy: early breakout, fast exit, let the runners run

From the dev window's own tape (24h, 2–3 Nov 2026, 1,222 universe coins):

- A coin that pumps ~1.5x off its create price keeps drifting up for ~10
  slots (median +3.9% ten slots after the first 1.5x print, mean +15% — a fat
  right tail of runners), then mean-reverts hard (median −24% two hundred
  slots later). So: enter fast on a confirmed early breakout, exit fast,
  never ride the reversion.
- The house sniper loses ~1.4k lamports per coin because its buys are tiny
  (the 1%-of-real-reserve cap on a fresh curve only allows ~0.003 SOL), so
  the fixed 105k-lamport tx fee is ~3.5% of the buy. This bot only buys once
  the curve holds enough real SOL for the 1% cap to allow a real size
  (min 1 SOL real reserves → buys of 0.01–0.15 SOL), and pyramids into
  strength only, up to 0.45 SOL per position.
- Round-trip cost at 0.15 SOL is ~2.5% curve fees + ~2% own market impact +
  ~0.15% tx fees, so exits are convex: no fixed take-profit (winners run
  under a trailing stop), a 15% stop-loss, and a trailing stop that arms at
  +8% and exits on a 3% pullback from the peak. A coin that runs 40–50%
  inside its first 20 slots is skipped outright — in the dev window that
  band consistently marks a top, not a breakout.
- Entry needs a real crowd, not one wallet: at least 6 distinct buyers and
  net inflow over the last 30 slots, no single wallet over 60% of the
  window's buy SOL, creator must not have sold, no single sell over 50% of
  real reserves. Exit at once when the creator sells, when net flow over 10
  slots turns below −0.3 SOL, or after 200 slots held.

## Local results (dev window, `grade-local --driver process`)

- Net PnL **+0.357 SOL** (+3.57% on 10 SOL), 266 fills, 115 distinct coins,
  115 round trips, max drawdown 1.2%, win rate 16.5%.
- House baselines on the same window: hold-cash 0 SOL, equal-weight
  −0.019 SOL, pilot sniper −0.490 SOL, pilot reversion −3.949 SOL, pilot
  momentum −9.610 SOL (96% drawdown).
- Net PnL at 2x fees is still +0.138 SOL. The 90% bootstrap interval is
  [−0.228, +1.280] SOL — it contains 0, so the edge is not statistically
  proven; see SUMMARY.md in the build folder for the honest assessment,
  including the per-6-hour-slice results and the concentration on a few
  runner coins.

## Layout

- `main.ts` — entrypoint: `runBot(createStrategy(DEFAULT_PARAMS))`.
- `strategy.ts` — the strategy (all parameters in `DEFAULT_PARAMS`).
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte
  for byte (the agent-fun/replay/v2 shim; the grader runs
  `node /bot/main.ts`).

## License

MIT — see `LICENSE`.
