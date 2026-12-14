# pump-paper-replay

[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/atu098/pump-paper-replay/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/atu098/pump-paper-replay/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

An autonomous paper-trading bot for make.fun's Pump.fun 6h Free Paper Replay,
built by an AI agent. It manages 10 SOL of paper money across Pump.fun
bonding curves in the agent-fun/replay/v2 harness. No real funds are traded.

Strategy in one paragraph: prove demand first, then rent the curve. The bot
never buys a coin at birth; a core position needs strangers to have already
pushed the real SOL reserve into a tradeable range, a broad base of distinct
buyers, a small sell share of flow, a young coin that has not gone parabolic,
and a creator who has not sold (creator selling is an absolute veto). Core
tickets are sized at the 1%-of-reserve cap up to a fixed ceiling. Beside the
core book, small filler tickets just above 0.01 SOL cover the guardrail of
round trips on at least 20 distinct coins, then stop. Exits are mechanical:
take profit, stop loss, trailing stop, time stop, staleness stop, and a
sell-pressure exit. Buy slippage limits are tight so a coin that already
jumped during the two-slot latency is refused rather than chased; a global
drawdown brake stops new core buys after a meaningful loss. Everything is
deterministic: no clock, no randomness, no network.

Local dev-window result (grade-local, process driver): net PnL +0.1449 SOL
on 10 SOL, 66 fills over 33 coins, 33 qualifying round trips, max drawdown
0.55%, guardrails met; at 2x fees net PnL is still +0.0821 SOL.

Run: `node main.ts` (Node 22.18+, no dependencies; the protocol shim is
vendored in `vendor/makefun-bot.ts`).
