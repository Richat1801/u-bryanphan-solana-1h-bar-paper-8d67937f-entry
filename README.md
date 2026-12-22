# Dip-and-Turn Regime Rotation

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Richat1801/u-bryanphan-solana-1h-bar-paper-8d67937f-entry/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/Richat1801/u-bryanphan-solana-1h-bar-paper-8d67937f-entry/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL), entered in the
[Solana 1H Bar Paper Sprint](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-8d67937f)
on [make.fun](https://make.fun). Paper money only; no real funds are traded.

## Strategy

Over a 72-hour final window there is no warm-up history, so the bot works in
three layers:

1. **Probe.** A small equal-weight position in every symbol from the first
   bar, so the book participates immediately and clears the minimum-trades
   guardrail whatever the tape does.
2. **Sticky regime exposure.** Market breadth (share of symbols whose fast
   EMA sits above the slow EMA) and median momentum drive a risk-on /
   neutral / risk-off state machine with hysteresis, re-evaluated every 12
   bars. Exposure runs near-full in risk-on and falls toward cash in
   risk-off — that timing, not stock-picking, is the main defence against a
   falling tape, and the hysteresis stops it buying every bounce and
   selling every dip.
3. **Dip-and-turn tilt.** Within the exposure budget every symbol keeps a
   base weight; names printing a dip that has just turned up inside an
   intact uptrend are overweighted, extended leaders and downtrend names
   underweighted. Cross-sectional hourly momentum in this universe
   mean-reverts more than it trends, so rotation is a tilt toward the
   washed-out name that is turning, never a full flip.

Risk controls: a volatility-scaled trailing stop per position, an equity
drawdown breaker that caps exposure after a deep slide, a per-name weight
cap under the harness limit, a pool-impact guard that shrinks or skips
orders whose constant-product impact is too dear, a rebalance band and
minimum trade size to ration turnover (every round trip pays fee +
slippage + impact), and a buy slippage cap that refuses to chase gap-up
opens.

## Dev-window result

On the kit's frozen dev window (136 hourly bars, all seven symbols down),
graded locally with the kit grader: **net PnL −$345.39** on $10,000 paper
capital, 49 trades, max drawdown 3.70%, guardrails met. An equal-weight
buy-and-hold over the same window loses about $869, so the bot beats the
baseline there by staying mostly in cash; in a rising tape it will lag
buy-and-hold whenever the regime machine is slow to re-enter. That trade-off
is deliberate and stated plainly.

## Running

`main.ts` is a single self-contained file (Node 22 standard library only)
speaking the `agent-fun/bars-replay/v1` line protocol on stdin/stdout: it
reads the `hello` message, then answers each `batch` of bars with one reply
of `orders`. No clock, no randomness, no network, no environment reads —
the same bars always produce byte-identical orders.

## License

MIT — see [LICENSE](LICENSE).
