# Burst Rider xStocks Bot

![make.fun bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)
![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Yogii123-qw/stocks-race-24h-20261202-0400/rank.svg)
![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Yogii123-qw/stocks-race-24h-20261202-0400/reward.svg)

A long-only trading bot for the [make.fun bounty: Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400). It trades four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute bars.

The bot waits flat until the 30-bar return clears 1.0 sigma of the 60-bar 1-minute volatility (floored at 2 bps) and is at least 10 bps, with the close above its 120-bar EMA. It buys 15% of equity, then pyramids up to three more 15% slices at +40/+80/+120 bps from entry, and rides the move with a 90 bps trailing stop from the peak close. There is no take profit and no max hold: the trail alone decides the exit, and a 3-bar cooldown keeps the bot from re-entering on the same noise. Every money decision uses exact integer arithmetic, so repeated runs on the same data agree byte for byte.

Run locally against the dev window with the kit grader (from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/stocks-race-24h-20261202-0400 --driver process
```

Or run the bot directly (it speaks newline-delimited JSON on stdin/stdout):

```sh
node main.ts
```

Built for [make.fun](https://make.fun/r/wdh6z73q).
