// pump-fun-6h-sprint: crowd-flow momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). The grader runs `node main.ts`; the harness feeds batches on stdin
// and reads one reply line per batch on stdout. Strategy logic lives in strategy.ts; the SDK
// shim in vendor/makefun-bot.ts is the kit's sdk/ts/makefun-bot.ts, vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
