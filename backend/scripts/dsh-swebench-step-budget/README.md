# dsh-swebench-step-budget

A small local DSH bundle installed into both paired SWE-bench profiles.

- Allows steps 1 through SWEBENCH_MAX_STEPS.
- Rejects the first agent/pre-step request beyond the limit.
- Writes $DSH_HOME/swebench-step-budget-exceeded.json so the benchmark runner can distinguish a budget stop from an ordinary DSH failure.
- Uses the same implementation in dsh_original and dsh_aci; both retain the native Headless composition.
