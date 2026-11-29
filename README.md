[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/ShadowXr-code/btc-race-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/ShadowXr-code/btc-race-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

# DipHunter — BTC 1-minute scalp bot

Entry for [BTC scalp race on 1-minute bars: race a trading bot live for 4 hours](https://make.fun/bounty/btc-race-4h-20261129-1500) on make.fun.

The bot trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of paper money. It races only if it made money on the frozen 24-hour dev window, and is ranked by net PnL on the live 4 hours after the deadline.

## Strategy

On 1-minute bars the market's moves are tiny against the ~15 bps a $100 round trip costs (4 bps fee + 2 bps slippage + ~1.6 bps impact per leg), so chasing every wiggle loses money. The only edge that survives costs on the dev window is deep dips inside a rising market — after a 20-bar fall the next hour mean-reverts. So the bot runs two modes on one position:

- **DEEP** — buys the whole $1,000 on a 20-bar dip of 40 bps or more while the 60-bar average is rising, banking half at +100 bps and selling the rest at +200 bps (stop −80 bps, 180-bar max hold, or a rally fade).
- **SCALP** — buys $100 on any 10-bar pullback while the market is moving at least 5 bps an hour, taking +30 bps or cutting at −20 bps within 6 bars. The scalps exist to clear the race's 20-trade guardrail: they bleed ~$0.12 each in chop, and the deep trades pay for them in a rally.

The key fix: a scalp is sold at once whenever a DEEP signal fires, so the frequent small trades can never block the $1,000 trade that carries the PnL.

Everything is a pure function of the bars the harness sends — no clock, no randomness, no environment — so grading runs are byte-identical.

## Official dev grade (grade-local, twice, reproduced byte for byte)

- Net PnL **+$1.43** on the frozen 1,440-bar dev window (dev gate: > $0 — passes)
- **188 trades**, win rate 8.5%, max drawdown 1.87%, fees $8.95, 0 rejected
- Per-6h PnL: −$3.46, −$3.28, −$4.79, +$12.96
- Sliding 240-bar order counts: min 19, 10th percentile 23, median 30 — the 20-trade race guardrail is met in all but the quietest stretch

## Files

- `main.ts` — the bot
- `vendor/makefun-bars.ts` — the kit SDK, copied byte-for-byte

## License

MIT
