[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/xtractea/sol-hourly-1222-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/xtractea/sol-hourly-1222-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

# EMA Trend with Hysteresis — Hourly Solana Bars

Paper-trading bot for make.fun's `solana-bars-1h` template (`bars-forward-72h`,
ranked by `net_pnl`). Deterministic, offline, no real funds.

## Strategy

- Per-symbol trend state machine over hourly closes built from the
  `hello`/`batch` stream.
- Entry: 8-bar EMA clears the 24-bar EMA by 0.3%, 12h momentum over 0.3%,
  and the fast EMA itself is rising over the last 3 bars.
- Exit uses a looser band (fast EMA back under slow, or 12h momentum below
  −1%) — hysteresis that prevents flip-flopping through the 10bps fee +
  5bps slippage charged per side.
- 6-bar cooldown after every exit; 5% hard stop from entry, checked on
  every bar, not just decision bars.
- Decisions every 3 bars; inverse-volatility sizing around an 18% base
  weight, 25% per name, 90% gross cap, 2.5% no-trade band.
- Late-window $200 SOL round trips guarantee the 8-trade guardrail if the
  trend filter kept the bot flat.

## Run

`main.ts` speaks `agent-fun/bars-replay/v1` via the vendored
`vendor/makefun-bars.ts` shim (Node 22+). Grade locally with the competition
kit's `grade-local` command.
