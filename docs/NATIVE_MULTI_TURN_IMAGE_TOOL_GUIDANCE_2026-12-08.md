# Multi-turn native image tool guidance — 2026-12-08

- Product remains 0.7.1; no upstream engine change. No new image API request or automatic retry.
- Expanded generate_image/edit_image tool descriptions for contextual follow-ups, new variations, explicit modifications, and clear acceptance of an earlier proposal. Tool arguments remain unchanged.
- Added a stable IMAGE_TOOL_GUIDANCE system instruction only when tools are available. It is merged into the leading system message, independent of persona. Keep tool_choice=auto, one validated call, and the existing approval/dispatch gates.
- Web history now retains successful Native image tool records as structured results, with the original prompt/instruction, historical image availability, and character-reference choice. Pending jobs are marked as pending or awaiting approval without pretending to be completed tool exchanges. Background completion appears once; no image paths or bytes are added by the history projection.
- The original arguments remain in the historical tool call. Browser history is contextual data, not an authority for dispatch; the server continues to resolve edits against same-session job storage and validate all calls.
- Gateway/Worker safe reload succeeded; official engine stayed up. HTTP 200 verified refreshed HTML and versioned app.js. Frontend full regression: 145/145; backend focused regression: 45/45.
- Actual model tool-call rate has not been measured in a controlled before/after test. No paid image generation was invoked for testing.
 
## Operational-status isolation

- Native image task history now projects the structured result from tool metadata instead of copying the displayed assistant queue, failure, or completion prose. Prior user text, ordinary assistant dialogue, and original visual tool arguments remain available.
- A completed image with failed visual feedback is represented as succeeded with visual_feedback_status=failed. Pending and cancelled jobs are not successful tool exchanges. Background parent/completion UI messages are deduplicated in model history.
- Gateway follow-up context excludes Native lifecycle prose when retrieving newer settled web messages. Tool guidance explicitly prohibits task-status text as visual content.
- Existing UI history is not rewritten. Old unmarked ordinary text and previously polluted tool arguments cannot be deterministically identified; the guidance instructs the model to recover earlier valid visual intent.
- Frontend full regression: 146/146. Backend targeted follow-up/tool/SDXL regression: 44/44. Safe reload and served HTML/JS cache revision verified; official engine restart count unchanged. No paid image requests.

- Final combined Gateway regression: 257/257 passed in 107.959 s; frontend 146/146 passed.
