# Project sync and AI retries (#138)

POST /api/intelligence/projects/sync accepts a full mailbox snapshot. Each project can
include learnedAliases, for example `["PO-45678", "CT-2026-45"]`. Supply up to 100
contract or order identifiers of up to 200 characters each, containing a digit.
Omission or an empty array withdraws prior numbers on the next sync. The rules
ignore single characters, ambiguous numbers and terms reserved by registered names
or aliases, including archived projects. Existing classifications change only on
re-evaluation.

The snapshot uses existing SQLite project context metadata. No migration is needed.
Rolling back ignores learnedAliases. Re-sync the snapshot after upgrading again.

Unknown AI errors such as EROFS become eligible after 24 hours until seven days
from the first failure. Known provider outages remain immediately eligible.
Response validation rejections stay excluded for the same provider, model and prompt.
See test/precision-llm-project.test.js for classification and retry fixtures.
