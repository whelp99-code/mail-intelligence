# FP5 isolated Mail native consumers

MR and MT are explicitly injected local consumers. They do not configure a
live account, register authority, activate a server binding, or replace a
native human approval UI. Generic CWOS writes remain disabled.

## W06 native-v2 archive reader

`CwosMasterReader` uses only GET `/api/cwos/v2/state` and GET
`/api/cwos/v2/normalized-projections/:planId`, with trusted `x-api-key`,
`x-workspace-id`, `x-principal-id` and machine `x-principal-kind` headers.
The old v1 list routes are not a fallback. Configuration additionally requires
`MAIL_INTELLIGENCE_CWOS_PRINCIPAL_ID`, `MAIL_INTELLIGENCE_CWOS_PRINCIPAL_KIND`
(`ai` or `service`) and `MAIL_INTELLIGENCE_CWOS_PLAN_ID`. Their live values must
come from the existing scoped CRM binding and persisted applied plan, not a
mailbox/Graph identity or a fixture. Partial configuration fails closed.

The response requires an ACTIVE native managed workspace, matching active
principal/membership, workspace at
envelope/state/projection/row levels, exact plan identity and archive authority.
Matching native archive references must retain `approved=false` and bind the
projection's semantic source digest/revision. Older references remain history.
Accounts and engagements are unconfirmed Mail link candidates, never native
work; persisted evidence retains archive authority, source plan/snapshot/hash/
version and reader principal separately from Graph identity. The two reads
remain explicitly non-atomic. Finance values are not imported as a new ledger.

### Explicit account-master GET

`MAIL_INTELLIGENCE_CWOS_ACCOUNT_MASTER_GET=1` selects the account-only contract
admitted by CRM PR56. It requires `service` identity and the existing private
key reference. After the same native workspace/principal/membership checks,
the reader uses GET `/api/cwos/accounts` with matching scope headers and no
step-up header. CRM must independently enable
`CWOS_V2_MAIL_READER_ACCOUNT_MASTER_GET=1`; this client does not change that
policy or activate a service.

Account rows are scoped by the authenticated server query, not a fabricated
row workspace field. Any returned explicit scope must still match. Count
mismatch, duplicate IDs, provider denial and redirects fail closed. No
engagement, finance or mutation route is called. Candidates retain
`ACCOUNT_MASTER_READ_ONLY` authority, semantic source digest and reader
identity, with `approved=false`, `nativeWork=false` and non-atomic read times.
This explicit mode does not use an archive plan or fall back on denial.
With the flag absent/zero, the archive reader and its required plan remain
unchanged. No schema migration or operational activation is included.

`verify-cwos-v2-master-reader.mjs` reuses the admitted CRM R1/RS scratch-template,
native HTTP commands and actual PG reader, with no network listener. Synthetic
archive rows are explicit owned-fixture initialization; service reads cannot
reconcile or mutate native state. It verifies replay, persisted Mail re-read,
quarantine/scope/actor denials, unchanged native state/audit/money and cleanup.
The subsequent read-only binding hardening has separately pinned app/auth/
real-PG-test bytes; it is not falsely covered by the historical R1 eight-pin
admission. A changed producer pin refuses before owned fixture creation.

## MR: source and correction to maintained CRM v2

### Automatic candidate-only MR

`MAIL_INTELLIGENCE_CWOS_CANDIDATES_ENABLED=1` explicitly enables the separate
candidate writer. Its `MAIL_INTELLIGENCE_CWOS_CANDIDATE_WRITER_BASE_URL`,
`_KEY_FILE` and `_PRINCIPAL_ID` come from the existing candidate-only CRM service
profile (`mailCandidateCreateOnly`), never the reader key. Despite its name,
CRM PR68 permits that same profile to GET one own candidate by deterministic ID
for conflict verification; no separate query credential or broader read grant
is required. The existing verified intake workspace and
expected mailbox email bind it; disabled/default mode performs no candidate
POST. No operational profile, key or service is created by this implementation.

After committed sync and local intake, a received mail with an unconfirmed
customer/project link or an extracted project candidate appends one source
candidate via POST `/api/cwos/v2/mail-candidates`. The DTO is a mail-source
envelope (subject, digest and source locator), not customer/project business
records; detailed hypotheses and evidence remain in Mail. Non-candidate mail
does not generate forced CRM work. Existing CRM data is never edited or
confirmed. Reader-derived native version provides CAS; each verified receipt
updates the batch version. Replay uses the same source revision/key, excluding
observation time. Source and grant epoch are rechecked before/after delivery.
Denial, CAS conflict and malformed receipts are visible intake failures/dead
letters and stop further delivery in that batch; committed mail remains local.
`candidatesDelivered` counts verified accepted receipts, including idempotent
replay; it does not falsely claim a net increase in CRM records. No bodies,
addresses or keys are printed.

On POST 409 only, the writer uses GET
`/api/cwos/v2/mail-candidates/mail-candidate-<sha256>` with the same service key
and workspace/principal headers, manual redirects and a 10-second timeout.
CRM restricts lookup to the authenticated workspace and creating principal;
list/count/state/account reads remain unavailable to this profile. Mail requires
the matching workspace envelope, non-stale integer runtime version, deterministic
ID, event ID, body digest, creator, provider, mailbox, source locator and subject,
plus `status=CANDIDATE`, `confirmed=false`, `freshness=producer_unverified` and
`version=1`. The by-ID DTO omits row workspace; any explicit row workspace must
still match. Missing or malformed required fields, denied/absent records and
content mismatches remain visible conflicts, never accepted deliveries. Source
and grant guards run again before accepting a verified replay.

Before a candidate POST, committed local audit records reserve its mailbox,
workspace and source message. The reservation records source digest, writer,
provider event and idempotency key, without body or credentials. A verified
delivery settles that reservation atomically with the delivery audit. Explicit
request rejection (including unresolved POST 409) settles as rejected in its own
committed transaction, not delivered. A failed settlement commit leaves the
reservation unresolved. Transport loss, server errors, unexpected success or invalid receipts
leave the outcome unknown. That fence refuses another POST of the same mailbox,
workspace and source message only. Other messages in the same batch and in later
syncs stay deliverable; their CAS version is the last verified receipt, or a fresh
reader version when the unresolved attempt may have advanced it. Later automatic
syncs, concurrent callers and process restarts refuse another POST of that source
with `CWOS_CANDIDATE_OUTCOME_UNKNOWN`; changing the
source revision does not clear an unresolved reservation. No automatic retry,
reconciliation GET or operator-clear endpoint is introduced. Existing uncertain
attempts predating this reservation cannot be reconstructed from missing audits;
they require existing evidence reconciliation, not replay. Disabling the writer
does not delete these audit records. No schema migration is required.

This contract is pinned to CRM merge
`a9122f11fe43b15587a244fb7105bce8ee6e8481` (PR68), specifically
`apps/api/src/app.ts`'s profile allowlist and
`apps/api/src/customer-work-os-v2-routes.ts`'s writer by-ID route/DTO.
Source inspection is not evidence of production deployment or live authority.

No generic command, list GET, PATCH, DELETE, confirmation or other writer route
is exposed. No schema migration is included. Adoption/rollback enables/disables
only this explicit binding and does not remove append-only CRM audit records.

`CwosMailCommandClient` uses the maintained state/command HTTP routes and
explicit server-bound workspace/principal/kind/API key. No actor comes from
mail content. `MailWorkIntakeService.receiveInCrm` exports an original
received date and stored-body digest. Source occurrence IDs include company
workspace, mailbox and a fingerprint of message/thread/internet ID/source
revision/attachment metadata; observation time is not a new occurrence.

`mapInCrm` requires a persisted explicit correction. Mapping is a separate
native human handoff, not machine step-up or archive approval. The client
checks scope before HTTP and requires a matching source/target receipt.
Stable command keys let the native PG manager handle replay, CAS and audit.
An ambiguous/lost transport result is retried with the same operation key,
not a new effect. Source/correction snapshots are rechecked before dispatch.

Archive references remain ARCHIVE_PROJECTION_ONLY/approved=false.
`business.reconcileNormalized` remains the producer's human-only command;
the Mail client does not expose an archive-to-approval bypass.

## MT: scoped original attachment to native Price upload

`PriceAttachmentUploader.proposal` captures a currently exposed, clean and
extraction-authorized Mail attachment. Existing quarantine policy applies;
missing scan/extraction authorization cannot become clean.

An approval claim is the exact proposal plus approvedBy/nonce/expiresAt,
signed with Ed25519 under
`mail-intelligence/price-upload-approval/v1` followed by a zero byte and
canonical JSON. The proposal binds purpose/company/mailbox/message/source
revision/source fingerprint/attachment ID/revision/name/size/byte digest.
The trusted key and Price session are injected out of band. The QA key is
fixture-only; no production issuer, grant registration or revocation
service is supplied by this local implementation.

The HTTP upload route requires `MAIL_INTELLIGENCE_PRICE_ORIGIN` in addition
to the approval public key and attachment bytes directory. The server sends
requests to the configured origin and rejects a different requested origin.
Unset the configured origin to disable the HTTP upload route. This gate
requires no database migration.

The exporter measures approved bytes and rechecks metadata after the
asynchronous byte read, before creating a manifest. It rechecks approval
and source before every subsequent request. Price performs native
manifest/chunk/complete and source-hash readback. The returned receipt
couples Mail provenance and Price batch/document/blob/hash. An identical
occurrence reuses its operation; different source occurrences with duplicate
bytes retain separate provenance batches but the native backend creates one
document/blob/job. Received bytes are not a financial conclusion.

Current finance reports, worker grants, bank completeness, tax readiness and
institution format acceptance are outside this upload/source-reader boundary.
Real scanner and real-account/source authority remain separate live gates.

## Reproducible integration checks

Run through the existing heavy-suite runner with limit2:

```text
NODE_ENV=test /admitted/crm/node_modules/.bin/tsx scripts/verify-mail-crm-native.mjs /admitted/crm
node scripts/verify-mail-price-native.mjs /admitted/price
```

MR checks the entire current CRM-R1-local-v2 source manifest and uses actual
maintained Fastify/PG with explicit fixture identities. MT pins the admitted
Price source_tables/casework/upload_routes bytes, drives actual native login
and FastAPI HTTP, downloads original bytes and reads source rows. Neither
uses a mocked domain port or writes counterpart business tables directly.
Counterpart initialization is fixture lifecycle through its existing APIs.

All subprocesses, API instances, DB pools and owned fixture roots close before
cleanup receipts are emitted. No fixed test sleeps or skipped integration
assertions. Missing installed producer/runtime dependencies are errors.

Coverage: REQ-MAIL-005/007/008, REQ-INT-004/011 and
REQ-KNOW-004/006/011. No schema migration or operational cutover is included.
Rollback removes the explicitly injected consumer binding; historical Mail
source/corrections and counterpart native receipts are not rewritten.
