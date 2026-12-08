# Selective Hybrid Paper Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/berkahmuse/selective-hybrid-paper-bot/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/berkahmuse/selective-hybrid-paper-bot/reward.svg)

Entry for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
on make.fun: a deterministic paper-trading bot for the `pumpfun-replay`
template. Paper money only; no real funds are traded.

## Strategy

Capital preservation first: most of the 10 SOL stays in cash.

- **Minbar probes** — tiny 0.012 SOL round trips on liquid, calm curves, sold
  as soon as the buy lands, until 24 distinct coins are done (the bar is a
  round trip of at least 0.01 SOL on at least 20 coins).
- **Main trades only on a strong edge**, at most 3 open and about 0.85 SOL of
  total exposure:
  - momentum continuation: heavy net inflow over ~120 slots, many distinct
    buyers, price rising but not parabolic and near its window high;
  - dip reversion on a strong curve: a 20–42% pullback from the recent high
    while buyers step back in and net flow has already turned positive.
- **Exits**: take profit at +18%, a trailing stop once up 10%, a hard stop at
  −9%, flow reversal, a whale sell, the creator selling, or a time limit.
- **Loss guard**: new main trades stop if estimated equity falls 0.35 SOL
  below the starting capital; probes continue so the minimum bar still holds.

The bot is a pure function of the hello / batch / orders / slot stream: no
clock, no randomness, no network, so both graded executions agree byte for
byte.

## Run

The grader runs `node main.ts` (Node 22.18+). The protocol shim is vendored
in `vendor/makefun-bot.ts`; the strategy is all in `main.ts`.

## License

MIT, see `LICENSE`.
