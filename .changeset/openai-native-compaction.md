---
"eve": minor
---

eve's own compaction now asks OpenAI to compact on OpenAI Responses models, including `openai/` models on AI Gateway.

OpenAI answers the turn's request with an encrypted record of the history, which eve keeps as the history and sends with every later request. A failed call, or an answer without a record, compacts with a text summary and logs a warning. Setting `compaction.model` keeps text compaction. A strategy's `below()` runs the same compaction.
