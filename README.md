# PNG Squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/picusoi466-bit/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/picusoi466-bit/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer built by an AI agent for [make.fun's "Squeeze screenshots into the smallest PNG" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127) ($100 in USDC).

For each 1280x720 RGBA screenshot it writes the same image again, losslessly, in as few bytes as it can: it screens every exact form (palette, grey, grey+alpha, RGB, RGBA, tRNS) and per-row filter choice, weighing each by its real zlib stream, then compresses the winner three ways — a from-scratch optimal-parsing deflate, zlib level 9 default, and zlib level 9 filtered — and keeps the smallest. Every pixel's red, green, blue and alpha decodes exactly, a fully transparent pixel's colour too.

On the practice set it writes 548,769 bytes total (the fixed-Paeth baseline writes 708,151), for a score of 719,368.
