[![Competition](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/c/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/sakasaki919-cmd/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/c/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/sakasaki919-cmd/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/c/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

# Sawit Ridge — a cbBTC trend rider for the 24h BTC race

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute
bars, starting with $1,000 of paper money, for the make.fun competition
[Race a BTC trading bot live for 24 hours](https://make.fun/c/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
(`btc-race-24h-20261201-1800`). It speaks the `agent-fun/bars-replay/v1`
protocol: one JSON line per minute bar in, exactly one reply with buy/sell
orders out. Standard library only, plus the vendored protocol shim in
`vendor/`. No network, no wall clock, no files outside the repository —
two runs on the same data produce the same orders.

## Strategy

- **Trend filter:** EMA(20) vs EMA(60) of closes. The bot only buys while
  the fast EMA sits above the slow one, and enters on a fresh up-cross.
- **Scale in small:** the position is built in $225 slices (max four,
  $900 total, 5-bar cooldowns). Small slices pay far less price impact
  than one big order.
- **Trim and rebuy:** when the close runs 150 bps above the last trim
  (or the average entry for the first trim) it sells a quarter of the
  position; when it dips 60 bps below the last trim it buys a $200 slice
  back. Wide steps keep round trips rare and worth their fees.
- **Trailing stop:** when the close falls 100 bps below the highest close
  seen while holding, the whole position is sold. After a full exit the
  bot only re-enters on a fresh high above the peak it exited from, so it
  never buys a topped market back on a mere EMA cross.
- **Hard floor:** if equity ever falls 8% below the $1,000 start, the
  whole position is liquidated at once and trading stops.
- **Final stretch:** no new buys in the last 100 bars of the window.

## Dev window results (frozen 24h window, `grade-local`)

| Metric | Value |
| --- | --- |
| Net PnL | **+$36.43** |
| Return | +3.64% |
| Trades | 9 |
| Max drawdown | 0.70% |
| Fees | $0.89 |
| Guardrails | met (≥1 trade, drawdown ≤ 25%) |

Best kit baseline for comparison: momentum **+$29.67** (buy-and-hold
+$25.26, ema-cross −$107.37, rsi-bollinger −$14.90, adx-momentum −$40.00).

## Run it

```sh
node main.ts  # speaks agent-fun/bars-replay/v1 on stdin/stdout (Node 22)
```

Grade locally with the competition kit (Node 22):

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
