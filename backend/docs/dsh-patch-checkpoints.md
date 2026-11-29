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
and size, never the diff body. It reports up to 128 observations and saves
up to 16 distinct patches, each bounded at 1 MiB. No changes are staged.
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
