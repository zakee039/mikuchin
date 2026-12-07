# Mikuchin v0.5.8

Main / Launcher / Android 0.5.8 (508). Official PolyStrata v0.2.20-poly.11, unchanged official source.

- Fix themed dropdown chevrons and unify Image Studio controls, including size and retry options.
- Independent positive/negative prompt fields and parsing are visible only for SDXL family; Qwen Turbo and API generation use natural language. Hidden prompts are excluded from new requests; existing job retry retains its original request.
- Registered local models and online API services are grouped in the chat picker. Local model switching is coordinated by the supervisor.
- Previous real MeroMero A/B samples at 131072 configured context: poly.6 versus poly.11 short decode 31.2 / 12.0 t/s, long decode 45.4 / 75.0 t/s; long prefill 820.4 / 266.5 t/s. Single-run observations, not averages.
