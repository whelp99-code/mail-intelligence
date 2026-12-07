# Project linking verification for #97 and #99

Baseline preflight checked clean origin/main `ae18c82262a85666a7a57c88874981ff6ea5e930` (includes #115). The fixed benchmark could not start. Its approved 50-row inputs, judgment mask, original scorer and provenance were unavailable. The earlier recorded 37/50 and 29/33 are historical. The similarly sized repository fixtures cover other evaluations. The acceptance gates remain at least 45/50, at least 30/33 excluding judgment rows, and zero new wrong links.

The seven regressions use synthetic analogues of the four bracket candidates and three missing candidates documented in #99. Candidate-stage history and historical provider inputs remain unknown.

## Deterministic contracts

- **REQ-PROJ-001/002/003/004.** Registered aliases inside square brackets must match the entire tag after whitespace, case and Unicode normalization. Ordinary subject and current-body aliases still use token boundaries. A registered full-width tag carries the original subject span. Existing explicit project-phrase proposals remain available.
- **REQ-INT-009/011.** `PrecisionIntelligenceService.syncNotionProjectKeys` previews an explicit Notion projection containing page UUIDs, business keys and names for one existing mailbox. `{ apply: true }` registers missing rows and updates the keys of uniquely bound imported rows in one transaction. MI stores a mailbox-scoped page-to-project binding and audits key changes. Missing keys and archived matches are skipped. Existing names, aliases, statuses and numeric project IDs are preserved. Conflicting identities abort the batch. The sync has no Notion write-back or reclassification path.
- **REQ-PROJ-001/004 and REQ-INT-009.** Selected stored-AI reconciliation can opt in to contextual evidence with `{ propagate: true, serialPeerIds: [...] }`. It checks mailbox-scoped thread messages and explicitly selected serial peers. A peer must have a confirmed project backed by exact current-message evidence. A unique contextual target stays a candidate, different project targets require review, and manual decisions take priority. Serial matches require an explicit label and exact token in the current subject or body.
- **REQ-INT-011.** `test/precision-persistence.test.js` covers the seven missing-link shapes, cross-mailbox and quoted-serial rejection, manual clears, mixed-project threads, registry drift and repeatability in synthetic SQLite.

No schema migration is required. Reverting the code removes the new entry points. If a future authorized apply has run, restore its pre-apply backup to roll back stored key and binding changes. Production deployment and the fixed-benchmark release gate remain unverified.
