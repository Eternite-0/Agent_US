# dsh-swebench-step-budget

A small local DSH bundle installed into both paired SWE-bench profiles.

- Selects the per-arm preset on the serial agent-created event, before the first turn (standard for raw, standard-aci for treatment).
- Allows steps 1 through SWEBENCH_MAX_STEPS.
- Rejects the first agent/pre-step request beyond the limit.
- Writes $DSH_HOME/swebench-step-budget-exceeded.json so the benchmark runner can distinguish a budget stop from an ordinary DSH failure.
- Uses the same implementation in dsh_original and dsh_aci; only the selected agent preset differs.
