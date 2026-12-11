# Measure what rolling summaries preserve

Build a repeatable evaluation that tells me which facts a model retains after one and several rounds of compaction. Exercise the gateway’s saved-chat summarization path using synthetic conversations that can be checked into the repository.

## Compare recall across checkpoints

Include decisions, constraints, exact identifiers, and unresolved questions. Include a correction where a later turn supersedes an earlier decision. Give each probe an expected answer and a documented scoring rule. Place the facts being tested far enough back that the probe cannot recover them from recent verbatim turns.

For each probe, compare answers from the same model with the full transcript and with compacted context. Keep the final question and generation settings consistent. Run probes independently so one answer cannot teach the next. Record the model, window, number of compactions, actual answer, and per-probe result. Flag baselines that exceed the model’s window. Report missed facts and stale answers alongside aggregate recall.

## Verification

Provide a deterministic offline test for the runner and scoring, including a deliberately lost identifier and a stale decision. Document a separate opt-in command for evaluating a real model and where to find the report. Keep live model quality scores out of the offline CI pass criteria. Run the tests and type check.
