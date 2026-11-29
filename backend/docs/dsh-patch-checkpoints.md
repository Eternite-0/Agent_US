# DSH tracked-patch checkpoints

Disabled by default. To observe candidates for a DSH benchmark, an operator
may point `SWEBENCH_DSH_CHECKPOINT_DIR` at an existing, private directory
outside the worker workspace, writable by the host runner only. Do not mount
it into the worker container or upload the captured patches by default.
The same setting applies to both DSH arms; the official grader never returns
hidden test targets or results to the agent.

The runner captures a tracked Git diff against the pinned prepared commit
before forwarding a provider request and once after runtime ends. Candidate
files are stored under `dsh-patches-*/<sha256>.diff` and are not modified by
later observations (including a return to the original working tree). The
telemetry reports only the ordinal request / phase, observation state, hash
and size, never the diff body. A candidate with state `limit` has a digest
but was **not saved**, so it is not eligible for automatic verification or
selection. One of the 128 observation slots is reserved for the final
runtime boundary. The recorder saves up to 16 distinct patches, each
bounded at 1 MiB. No changes are staged.
The current checkpoint release does not cover untracked files or create a
durable archive automatically. A boundary observation is not a test result.

The final worktree is still the only patch used by the published grader.
This observational mode does not choose a better patch, change a termination
status, implement auto-stop, or substitute any provider evidence. The
timing of an opt-in run includes host checkpoint overhead.

The no-cost GitHub preflight exercises both DSH profiles through Docker:
the deterministic provider fixture edits a tracked file then restores
it; the host proves it can reapply the saved intermediate patch after
the worker exits. The fixture exercises only a temporary Git repository.

Preflight now checks the checkpoint with a fixed operator-owned assertion
in a fresh temporary directory using baseline bytes read from the pinned
synthetic commit before the worker starts. It requires the unpatched
baseline to fail and the exact recorded SHA-256 and byte count to produce a
passing candidate. It checks one regular text fixture; it does not execute
candidate code or model-supplied tests and does not change the worker tree.
This is a wiring validation, not a public-test policy or a SWE-bench score.
