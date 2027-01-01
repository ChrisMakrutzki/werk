---
every: 7d
agent: balanced
labels: [tests]
max_issues: 1
context: [werk log --stats]
---
Find tests in this repository that do not give the same result on every run, and propose fixing the most solid one.

Look through the test suite for tests that depend on:

- **Timing:** sleeps, real timers, `Date.now()` or the wall clock without injection, timeouts close to the work they bound.
- **Order:** shared module or global state, shared temp paths or fixed ports, a test that needs another one to run first.
- **The network:** real hosts, DNS, live registries.

The context below is `werk log --stats`. Its `recurring` section lists gates that failed more than once for a job: that is the evidence of flakiness. Combine it with what you find in the tests. A test that sits near a repeated gate failure ranks above one that only looks suspicious.

Propose only with concrete evidence. Each proposal names:

- the file and line of the test (or the helper it uses),
- why it is nondeterministic,
- a suggested fix, and how to show the fix holds (run the test N times, or run the suite shuffled).

One proposal per root cause. Give it a fingerprint like `flaky-<file-or-cause-slug>`, for example `flaky-queue-test-timeout`. When nothing is solid, write `{"noop": true}`.
