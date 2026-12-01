# Changelog

## 2.6.1

- Stateless role handling: roles auto-number member names, infer CLI brand targets (`codex`, `claude`, `agy`), and classify generic English managed tiers (`lead`, `reviewer`, `scout`, `base`) without external role-table files.
- Priority scheduling with team inheritance, memory-watermark admission, and `freeMemoryMB` / `runningCount` / `maxRunning` / `queuedCount` telemetry.
- Peer board mention rate-limiting and reset on owner/parent activity.
- Copyable `wakeCmd` (`futureaide-wait`), inline final reports up to 25,000 code points with file spillover, isolated Git worktrees with safe merge, and Win32 Job Object process containment.
