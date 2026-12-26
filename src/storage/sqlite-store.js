import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { bridgeAttachmentDraftPrincipals } from './attachment-migration-bridge.js';
import {
  getHandledElsewhere as getHandledElsewhereRecord,
  markHandledElsewhere as markHandledElsewhereRecord,
  undoHandledElsewhere as undoHandledElsewhereRecord,
} from '../application/handled-elsewhere.js';

import { deriveOperationalClassification } from '../domain/operational-classification.js';
import { planNotionProjectSync } from '../domain/project-registry-diagnostic.js';
import { PROJECT_REVIEW_REASONS } from '../domain/precision-classifier.js';
import { AI_PROJECT_SOURCE, isAiProjectDecision } from '../domain/precision-llm-project.js';
import { normalizeIntelligentSearchToken, tokenizeIntelligentSearchText } from '../domain/intelligent-search.js';
import { planProjectRegistration, planProjectBatch, normalizeProjectKey, normalizeProjectName } from '../domain/project-registration.js';
import {
  WORKLINK_PROJECTION_PROVIDER,
  WORKLINK_PROJECTION_VERSION,
  classificationWritePayload,
  isProtectedWorkLinkProjection,
  isWorkLinkDerivedClassification,
  workLinkCandidateProjection,
} from '../domain/work-link-projection.js';

const STATUS_VALUES = new Set(['urgent', 'active', 'waiting', 'done', 'reference']);
const FEEDBACK_VALUES = new Set(['urgent', 'active', 'waiting', 'done', 'reference']);
const PRECISION_WORK_STATES = new Set([
  'action_required', 'waiting', 'decision_required',
  'completed', 'reference', 'review_required',
]);
const PRECISION_NEXT_ACTORS = new Set([
  'me', 'internal_team', 'external_party', 'shared', 'none', 'unknown',
]);
const PRECISION_PRIORITIES = new Set(['critical', 'high', 'normal', 'low']);
const PRECISION_PROJECT_RESOLUTIONS = new Set(['confirmed', 'candidate', 'unassigned', 'review_required']);
// The provider never saw the mail, so it is asked again as soon as the provider is back.
const PROVIDER_OUTAGES = JSON.stringify([
  'OAUTH_PROVIDER_NOT_INSTALLED', 'OAUTH_PROVIDER_NOT_AUTHENTICATED', 'OAUTH_RELOGIN_REQUIRED',
]);
// The model answered and the answer about this mail was refused, so asking again would not help.
const REFUSED_ANSWERS = JSON.stringify([
  'LLM_JSON_INVALID', 'LLM_SCHEMA_INVALID', 'LLM_MESSAGE_UNKNOWN', 'LLM_MESSAGE_OMITTED', 'LLM_ENUM_INVALID',
  'LLM_CONFIDENCE_INVALID', 'LLM_EVIDENCE_REJECTED', 'OAUTH_PROVIDER_TOOL_USE_REJECTED', 'OAUTH_PROVIDER_OUTPUT_TOO_LARGE',
]);
// Any other failure (exhausted quota, timeout, a full disk) may or may not be the mail's fault: asked again once a day, for a week.
const DAY_MS = 86_400_000;
const PRECISION_DUE = new Set(['exact', 'date', 'relative', 'ambiguous', 'none']);

function isoNow() {
  return new Date().toISOString();
}

function jsonText(value, fallback) {
  try {
    return JSON.stringify(value ?? fallback);
  } catch {
    return JSON.stringify(fallback);
  }
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(String(value || ''));
  } catch {
    return fallback;
  }
}

function number(value) {
  return Number(value ?? 0);
}

function normalizeEmail(value = '') {
  return String(value || '').trim().toLowerCase();
}

function normalizeSubject(value = '') {
  return String(value || '')
    .replace(/^(re|fw|fwd)\s*:\s*/gi, '')
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function boundedLimit(value, fallback = 25, max = 500) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, max);
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, '\'\'')}'`;
}

function migrationVersion(name) {
  const match = String(name).match(/^(\d+)_.*\.sql$/);
  return match ? Number(match[1]) : null;
}

function ensurePrivateDirectorySync(directoryPath) {
  if (!existsSync(directoryPath)) {
    mkdirSync(directoryPath, { recursive: true, mode: 0o700 });
    chmodSync(directoryPath, 0o700);
    return;
  }
  const metadata = statSync(directoryPath);
  if (!metadata.isDirectory()) throw new Error(`Storage path is not a directory: ${directoryPath}`);
  const mode = metadata.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`Storage directory must be owner-only (0700): ${directoryPath}`);
  }
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function workLinkSourceSnapshot(messages, toMessage = (value) => value) {
  const hash = createHash('sha256').update('worklink-source-v1\n');
  let count = 0;
  for (const value of messages) {
    const message = toMessage(value);
    hash.update(JSON.stringify([
      message.databaseId, message.id, message.changeKey, message.conversationId,
      message.subject, message.from, message.fromName, message.body, message.bodyPreview,
      message.parentFolderId, message.receivedAt, message.sentAt, message.deletedAt,
    ])).update('\n');
    count += 1;
  }
  return { count, hash: hash.digest('hex') };
}

const SENT_FOLDER_PATTERN = /^(?:sent|sentitems|sent items|sent mail|보낸 편지함|보낸메일함|보낸 메일함)$/i;
const DELETED_FOLDER_PATTERN = /^(?:deleteditems|deleted items|trash|지운 편지함|삭제된 항목|휴지통)$/i;
const DRAFT_FOLDER_PATTERN = /^(?:drafts|draft|임시 보관함|임시보관함)$/i;
const JUNK_FOLDER_PATTERN = /^(?:junkemail|junk email|junk|spam|정크 메일|스팸)$/i;

function folderFlags(row = {}) {
  const folderName = String(row.folder_display_name || row.folder_well_known_name || '').trim();
  const wellKnown = String(row.folder_well_known_name || '').trim();
  const comparable = wellKnown || folderName;
  return {
    folderName,
    folderWellKnownName: wellKnown,
    isOutgoing: SENT_FOLDER_PATTERN.test(comparable) || SENT_FOLDER_PATTERN.test(folderName),
    isDeletedFolder: DELETED_FOLDER_PATTERN.test(comparable) || DELETED_FOLDER_PATTERN.test(folderName),
    isDraftFolder: DRAFT_FOLDER_PATTERN.test(comparable) || DRAFT_FOLDER_PATTERN.test(folderName),
    isJunkFolder: JUNK_FOLDER_PATTERN.test(comparable) || JUNK_FOLDER_PATTERN.test(folderName),
  };
}

function rowToMessage(row, recipients = []) {
  const grouped = { to: [], cc: [], bcc: [], replyTo: [] };
  const folders = folderFlags(row);
  for (const recipient of recipients) {
    grouped[recipient.recipient_type]?.push({
      emailAddress: {
        address: recipient.email,
        name: recipient.display_name || '',
      },
    });
  }
  return {
    id: row.graph_id,
    databaseId: number(row.id),
    changeKey: row.change_key || '',
    conversationId: row.conversation_id || '',
    internetMessageId: row.internet_message_id || '',
    subject: row.subject || '',
    from: row.sender_email || 'unknown',
    fromName: row.sender_name || '',
    toRecipients: grouped.to,
    ccRecipients: grouped.cc,
    bccRecipients: grouped.bcc,
    replyTo: grouped.replyTo,
    cc: grouped.cc.map((item) => item.emailAddress.address),
    receivedAt: row.received_at || '',
    sentAt: row.sent_at || '',
    importance: row.importance || 'normal',
    inferenceClassification: row.inference_classification || '',
    flagStatus: row.flag_status || '',
    categories: parseJson(row.categories_json, []),
    isRead: Boolean(row.is_read),
    isDraft: Boolean(row.is_draft),
    hasAttachments: Boolean(row.has_attachments),
    isPromotional: Boolean(row.is_promotional),
    bodyPreview: row.body_preview || '',
    body: row.body_text || row.body_preview || '',
    webLink: row.web_link || '',
    parentFolderId: row.parent_folder_graph_id || '',
    folderName: folders.folderName,
    folderWellKnownName: folders.folderWellKnownName,
    isOutgoing: folders.isOutgoing,
    isDeletedFolder: folders.isDeletedFolder,
    isDraftFolder: folders.isDraftFolder,
    isJunkFolder: folders.isJunkFolder,
    deletedAt: row.deleted_at || null,
    removedReason: row.removed_reason || '',
  };
}

function attachmentRow(row) {
  if (!row) return null;
  return {
    databaseId: number(row.id),
    messageDatabaseId: number(row.message_id),
    graphAttachmentId: row.graph_id || '',
    attachmentType: row.attachment_type || '',
    name: row.name || '',
    contentType: row.content_type || '',
    size: number(row.size_bytes),
    isInline: Boolean(row.is_inline),
    contentId: row.content_id || '',
    lastModifiedAt: row.last_modified_at || null,
    source: parseJson(row.source_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// CRM parties are supplied as name:role pairs. Never search for the role itself.
function projectSearchTerms(project, parties = '') {
  const names = parties.split(/[,;|/\n]+/).map((pair) => pair.split(':')[0]);
  return [...new Set([project.name, ...project.aliases, ...names]
    .map(normalizeProjectSignal).filter((term) => term.length >= 2 && !/^\d{4}$/.test(term)))];
}

function normalizeProjectSignal(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function projectRow(row) {
  if (!row) return null;
  return {
    id: number(row.id),
    mailboxId: number(row.mailbox_id),
    projectKey: row.project_key,
    name: row.name,
    normalizedName: row.normalized_name,
    aliases: parseJson(row.aliases_json, []),
    status: row.status,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function learningPolicyRow(row) {
  if (!row) return null;
  return {
    id: number(row.id),
    policyKey: row.policy_key,
    scope: row.scope,
    senderEmail: row.sender_email,
    conversationId: row.conversation_id || '',
    subjectTemplate: row.subject_template || '',
    subjectTokens: parseJson(row.subject_tokens_json, []),
    overrides: parseJson(row.overrides_json, {}),
    reasonCode: row.reason_code || '',
    note: row.note || '',
    sourceGraphId: row.source_graph_id || '',
    policyVersion: number(row.policy_version),
    active: number(row.active) === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function precisionRow(row) {
  if (!row) return null;
  const classification = {
    messageId: row.graph_id || '',
    databaseMessageId: number(row.message_id),
    workState: row.work_state,
    nextActor: row.next_actor,
    priority: row.priority,
    dueText: row.due_text || '',
    dueAt: row.due_at || null,
    duePrecision: row.due_precision,
    primaryProjectId: row.primary_project_id == null ? null : number(row.primary_project_id),
    projectName: row.project_name || '',
    projectKey: row.project_key || '',
    projectResolution: row.project_resolution,
    projectCandidate: parseJson(row.project_candidate_json, null),
    signals: parseJson(row.signals_json, []),
    evidence: parseJson(row.evidence_json, {}),
    deadlines: parseJson(row.evidence_json, {})?.due?.deadlines || [],
    confidence: parseJson(row.confidence_json, {}),
    reviewReasons: parseJson(row.review_reasons_json, []),
    source: row.source,
    provider: row.provider,
    model: row.model,
    promptVersion: row.prompt_version,
    reviewStatus: row.review_status,
    fingerprint: row.fingerprint,
    analyzedAt: row.analyzed_at,
    correctedAt: row.corrected_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  classification.operational = deriveOperationalClassification(classification);
  return classification;
}

export class SQLiteMailStore {
  constructor({
    databasePath,
    migrationsDir = resolve('migrations'),
    now = isoNow,
    initialize = true,
  }) {
    if (!databasePath || !isAbsolute(databasePath)) {
      throw new Error('databasePath must be an absolute path.');
    }
    this.databasePath = resolve(databasePath);
    this.migrationsDir = resolve(migrationsDir);
    this.now = now;
    this.closed = false;
    this.txDepth = 0;
    this.initialize = initialize;
    const databaseDirectory = dirname(this.databasePath);
    if (initialize) ensurePrivateDirectorySync(databaseDirectory);
    else if (!existsSync(this.databasePath)) throw new Error('Existing database required.');
    this.db = new DatabaseSync(this.databasePath);
    this.db.function('project_signal', { deterministic: true }, normalizeProjectSignal);
    this.db.function('intelligent_normalize_email', { deterministic: true }, (value) => normalizeEmail(value));
    this.db.function('intelligent_identifier_matches', { deterministic: true }, (text, identifier) => {
      const expected = normalizeIntelligentSearchToken(identifier).toLowerCase();
      return tokenizeIntelligentSearchText(text).some((token) => normalizeIntelligentSearchToken(token).toLowerCase() === expected) ? 1 : 0;
    });
    if (initialize) {
      this.configure();
      this.migrate();
      this.protectDatabaseFiles();
    } else {
      this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY;');
    }
  }

  protectDatabaseFiles() {
    if (!this.initialize) return;
    for (const candidate of [this.databasePath, `${this.databasePath}-wal`, `${this.databasePath}-shm`]) {
      if (!existsSync(candidate)) continue;
      chmodSync(candidate, 0o600);
    }
  }

  configure() {
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA wal_autocheckpoint = 64;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);
    const files = readdirSync(this.migrationsDir)
      .filter((name) => migrationVersion(name) !== null)
      .sort((a, b) => migrationVersion(a) - migrationVersion(b));
    const getApplied = this.db.prepare('SELECT version, name, checksum FROM schema_migrations WHERE version = ?');
    const insertApplied = this.db.prepare(
      'INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)',
    );

    // Validate all existing history before filling lower-numbered migration gaps.
    const migrations = files.map((name) => {
      const version = migrationVersion(name);
      const source = readFileSync(join(this.migrationsDir, name), 'utf8');
      const checksum = digest(source);
      const applied = getApplied.get(version);
      if (applied && (applied.name !== name || applied.checksum !== checksum)) {
        throw new Error(`Migration ${version} checksum or name changed after application.`);
      }
      return { version, name, source, checksum };
    });

    for (const { version, name, source, checksum } of migrations) {
      if (getApplied.get(version)) continue;
      this.transaction(() => {
        const attachments = getApplied.get(6);
        if (name === '009_mail_send_draft_principals.sql'
          && attachments?.name === '006_mail_attachments.sql'
          && attachments.checksum === '8b81b2bab51ac5853eb2c37737a9cc1bfd7b2111dd8fe52d4913a892d47cc0df') {
          bridgeAttachmentDraftPrincipals(this.db, source);
        } else {
          this.db.exec(source);
        }
        insertApplied.run(version, name, checksum, this.now());
      });
    }
  }

  transaction(operation) {
    if (this.txDepth > 0) return operation();
    this.txDepth += 1;
    let began = false;
    try {
      try {
        this.db.exec('BEGIN IMMEDIATE;');
        began = true;
      } catch (error) {
        throw Object.assign(error, { code: error?.code || 'TX_BEGIN_FAILED' });
      }
      const result = operation();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      if (began) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // Keep the original commit/operation error.
        }
      }
      throw error;
    } finally {
      this.txDepth = 0;
      this.protectDatabaseFiles();
    }
  }

  ensureMailbox({ key, address = '', graphUser = '', displayName = '' }) {
    const mailboxKey = String(key || 'me').trim().toLowerCase();
    if (!mailboxKey) throw new Error('mailbox key is required.');
    const now = this.now();
    return this.db.prepare(`
      INSERT INTO mailboxes(mailbox_key, address, graph_user, display_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(mailbox_key) DO UPDATE SET
        address = CASE WHEN excluded.address <> '' THEN excluded.address ELSE mailboxes.address END,
        graph_user = CASE WHEN excluded.graph_user <> '' THEN excluded.graph_user ELSE mailboxes.graph_user END,
        display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE mailboxes.display_name END,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(mailboxKey, String(address), String(graphUser), String(displayName), now, now);
  }

  getMailbox(key) {
    return this.db.prepare('SELECT * FROM mailboxes WHERE mailbox_key = ?').get(String(key || '').toLowerCase()) || null;
  }

  ensureFolder({ mailboxId, graphId, wellKnownName = '', displayName = '', parentGraphId = '' }) {
    if (!mailboxId || !graphId) throw new Error('mailboxId and graphId are required.');
    const now = this.now();
    return this.db.prepare(`
      INSERT INTO mail_folders(
        mailbox_id, graph_id, well_known_name, display_name, parent_graph_id,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mailbox_id, graph_id) DO UPDATE SET
        well_known_name = CASE WHEN excluded.well_known_name <> '' THEN excluded.well_known_name ELSE mail_folders.well_known_name END,
        display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE mail_folders.display_name END,
        parent_graph_id = CASE WHEN excluded.parent_graph_id <> '' THEN excluded.parent_graph_id ELSE mail_folders.parent_graph_id END,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(
      mailboxId,
      String(graphId),
      String(wellKnownName),
      String(displayName),
      String(parentGraphId),
      now,
      now,
    );
  }

  getFolder({ mailboxId, graphId, wellKnownName }) {
    if (graphId) {
      return this.db.prepare('SELECT * FROM mail_folders WHERE mailbox_id = ? AND graph_id = ?')
        .get(mailboxId, graphId) || null;
    }
    return this.db.prepare('SELECT * FROM mail_folders WHERE mailbox_id = ? AND well_known_name = ?')
      .get(mailboxId, wellKnownName || '') || null;
  }

  clearFolderCursor(folderId, { errorCode = '', errorMessage = '' } = {}) {
    this.db.prepare(`
      UPDATE mail_folders SET
        delta_link = '', next_link = '', sync_state = 'idle',
        last_error_code = ?, last_error_message = ?, updated_at = ?
      WHERE id = ?
    `).run(errorCode, errorMessage, this.now(), folderId);
  }

  startSyncRun({ mailboxId, folderId, runType, cursorStart = '' }) {
    const now = this.now();
    const result = this.db.prepare(`
      INSERT INTO sync_runs(
        mailbox_id, folder_id, run_type, status, cursor_start,
        started_at, updated_at
      ) VALUES (?, ?, ?, 'running', ?, ?, ?)
    `).run(mailboxId, folderId, runType, String(cursorStart || ''), now, now);
    this.db.prepare(`
      UPDATE mail_folders SET
        sync_state = 'running', last_sync_started_at = ?,
        last_error_code = '', last_error_message = '', updated_at = ?
      WHERE id = ?
    `).run(now, now, folderId);
    return number(result.lastInsertRowid);
  }

  recordSyncFailure(syncRunId, folderId, error, status = 'failed') {
    const now = this.now();
    const code = String(error?.code || 'SYNC_FAILED').slice(0, 120);
    const message = String(error?.message || 'Sync failed.').slice(0, 1000);
    this.transaction(() => {
      this.db.prepare(`
        UPDATE sync_runs SET status = ?, error_code = ?, error_message = ?, completed_at = ?, updated_at = ?
        WHERE id = ?
      `).run(status, code, message, now, now, syncRunId);
      this.db.prepare(`
        UPDATE mail_folders SET sync_state = ?, last_error_code = ?, last_error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(status === 'interrupted' ? 'interrupted' : 'failed', code, message, now, folderId);
    });
  }

  completeSyncRun(syncRunId, folderId, cursorEnd = '') {
    const now = this.now();
    this.transaction(() => {
      this.db.prepare(`
        UPDATE sync_runs SET status = 'completed', cursor_end = ?, completed_at = ?, updated_at = ?
        WHERE id = ?
      `).run(String(cursorEnd || ''), now, now, syncRunId);
      this.db.prepare(`
        UPDATE mail_folders SET
          sync_state = 'idle', last_sync_completed_at = ?,
          last_error_code = '', last_error_message = '', updated_at = ?
        WHERE id = ?
      `).run(now, now, folderId);
    });
  }

  applyDeltaPage({
    mailboxId,
    folderId,
    syncRunId,
    pageIndex,
    requestUrl = '',
    items = [],
    nextLink = '',
    deltaLink = '',
  }) {
    return this.transaction(() => {
      let upserts = 0;
      let deletions = 0;
      const affectedThreads = new Set();
      for (const item of items) {
        if (item.kind === 'removed') {
          const result = this.markMessageRemoved({ mailboxId, folderId, item });
          deletions += result.changed ? 1 : 0;
          if (result.threadId) affectedThreads.add(result.threadId);
        } else {
          const result = this.upsertNormalizedMessage({ mailboxId, folderId, message: item });
          upserts += result.changed ? 1 : 0;
          if (result.threadId) affectedThreads.add(result.threadId);
        }
      }
      for (const threadId of affectedThreads) this.recomputeThread(threadId);

      const now = this.now();
      this.db.prepare(`
        UPDATE mail_folders SET
          next_link = ?,
          delta_link = CASE WHEN ? <> '' THEN ? ELSE delta_link END,
          sync_state = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        String(nextLink || ''),
        String(deltaLink || ''),
        String(deltaLink || ''),
        nextLink ? 'running' : 'idle',
        now,
        folderId,
      );
      this.db.prepare(`
        INSERT INTO sync_pages(
          sync_run_id, page_index, request_url_hash, item_count,
          upsert_count, deletion_count, next_link, delta_link, applied_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        syncRunId,
        pageIndex,
        requestUrl ? digest(requestUrl) : '',
        items.length,
        upserts,
        deletions,
        String(nextLink || ''),
        String(deltaLink || ''),
        now,
      );
      this.db.prepare(`
        UPDATE sync_runs SET
          pages_processed = pages_processed + 1,
          items_received = items_received + ?,
          upserts = upserts + ?, deletions = deletions + ?,
          cursor_end = CASE WHEN ? <> '' THEN ? WHEN ? <> '' THEN ? ELSE cursor_end END,
          updated_at = ?
        WHERE id = ?
      `).run(
        items.length,
        upserts,
        deletions,
        String(deltaLink || ''),
        String(deltaLink || ''),
        String(nextLink || ''),
        String(nextLink || ''),
        now,
        syncRunId,
      );
      return { upserts, deletions, items: items.length };
    });
  }

  upsertNormalizedMessage({ mailboxId, folderId, message }) {
    if (!message?.graphId) throw new Error('Normalized message graphId is required.');
    const previous = this.db.prepare(`
      SELECT id, change_key, graph_modified_at, deleted_at, thread_id, first_seen_at,
             subject, sender_email, sender_name, body_preview, body_text, source_json,
             internet_message_id, conversation_id, received_at
      FROM messages WHERE mailbox_id = ? AND graph_id = ?
    `).get(mailboxId, message.graphId);
    if (previous && message.contentIncomplete === true) {
      let preservedSource = message.source;
      if (previous.source_json) {
        try {
          preservedSource = JSON.parse(previous.source_json);
        } catch {
          preservedSource = message.source;
        }
      }
      message = {
        ...message,
        subject: message.subject || previous.subject || '',
        sender: message.sender?.email
          ? message.sender
          : { email: previous.sender_email || '', name: previous.sender_name || '' },
        bodyPreview: message.bodyPreview || previous.body_preview || '',
        bodyText: message.bodyText || previous.body_text || '',
        internetMessageId: message.internetMessageId || previous.internet_message_id || '',
        conversationId: message.conversationId || previous.conversation_id || '',
        receivedAt: message.receivedAt || previous.received_at || '',
        source: preservedSource,
        recipients: (message.recipients || []).length ? message.recipients : null,
      };
    }
    const sender = message.sender?.email ? this.upsertPerson(message.sender) : null;
    const thread = message.conversationId
      ? this.upsertThread(mailboxId, message.conversationId, message.subject, message.receivedAt)
      : null;
    const now = this.now();
    const row = this.db.prepare(`
      INSERT INTO messages(
        mailbox_id, folder_id, thread_id, graph_id, internet_message_id,
        change_key, conversation_id, subject, normalized_subject,
        sender_person_id, sender_email, sender_name, received_at, sent_at,
        graph_created_at, graph_modified_at, importance, inference_classification,
        flag_status, categories_json, is_read, is_draft, has_attachments,
        is_promotional, body_preview, body_text, web_link,
        parent_folder_graph_id, removed_reason, deleted_at, source_json,
        first_seen_at, last_seen_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?, ?
      )
      ON CONFLICT(mailbox_id, graph_id) DO UPDATE SET
        folder_id = excluded.folder_id,
        thread_id = excluded.thread_id,
        internet_message_id = excluded.internet_message_id,
        change_key = excluded.change_key,
        conversation_id = excluded.conversation_id,
        subject = excluded.subject,
        normalized_subject = excluded.normalized_subject,
        sender_person_id = excluded.sender_person_id,
        sender_email = excluded.sender_email,
        sender_name = excluded.sender_name,
        received_at = excluded.received_at,
        sent_at = excluded.sent_at,
        graph_created_at = excluded.graph_created_at,
        graph_modified_at = excluded.graph_modified_at,
        importance = excluded.importance,
        inference_classification = excluded.inference_classification,
        flag_status = excluded.flag_status,
        categories_json = excluded.categories_json,
        is_read = excluded.is_read,
        is_draft = excluded.is_draft,
        has_attachments = excluded.has_attachments,
        is_promotional = excluded.is_promotional,
        body_preview = excluded.body_preview,
        body_text = excluded.body_text,
        web_link = excluded.web_link,
        parent_folder_graph_id = excluded.parent_folder_graph_id,
        removed_reason = '',
        deleted_at = NULL,
        source_json = excluded.source_json,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(
      mailboxId,
      folderId,
      thread?.id || null,
      message.graphId,
      message.internetMessageId || '',
      message.changeKey || '',
      message.conversationId || '',
      message.subject || '',
      normalizeSubject(message.subject),
      sender?.id || null,
      message.sender?.email || '',
      message.sender?.name || '',
      message.receivedAt || null,
      message.sentAt || null,
      message.createdAt || null,
      message.modifiedAt || null,
      message.importance || 'normal',
      message.inferenceClassification || '',
      message.flagStatus || '',
      jsonText(message.categories, []),
      message.isRead ? 1 : 0,
      message.isDraft ? 1 : 0,
      message.hasAttachments ? 1 : 0,
      message.isPromotional ? 1 : 0,
      message.bodyPreview || '',
      message.bodyText || '',
      message.webLink || '',
      message.parentFolderId || '',
      jsonText(message.source || {}, {}),
      previous?.first_seen_at || now,
      now,
      now,
    );

    if (!previous?.id && row.first_seen_at === null) {
      this.db.prepare('UPDATE messages SET first_seen_at = ? WHERE id = ?').run(now, row.id);
    }
    if (Array.isArray(message.recipients)) this.replaceRecipients(row.id, message.recipients);
    if (Array.isArray(message.attachments)) this.replaceAttachments(row.id, message.attachments);

    const changed = !previous
      || previous.change_key !== (message.changeKey || '')
      || previous.graph_modified_at !== (message.modifiedAt || null)
      || previous.deleted_at !== null;
    return { id: number(row.id), threadId: row.thread_id ? number(row.thread_id) : null, changed };
  }

  markMessageRemoved({ mailboxId, folderId, item }) {
    const previous = this.db.prepare(
      'SELECT id, thread_id, deleted_at FROM messages WHERE mailbox_id = ? AND graph_id = ?',
    ).get(mailboxId, item.graphId);
    const now = this.now();
    const row = this.db.prepare(`
      INSERT INTO messages(
        mailbox_id, folder_id, graph_id, removed_reason, deleted_at,
        source_json, first_seen_at, last_seen_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mailbox_id, graph_id) DO UPDATE SET
        folder_id = excluded.folder_id,
        removed_reason = excluded.removed_reason,
        deleted_at = COALESCE(messages.deleted_at, excluded.deleted_at),
        source_json = excluded.source_json,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at
      RETURNING id, thread_id, deleted_at
    `).get(
      mailboxId,
      folderId,
      item.graphId,
      item.reason || 'changed',
      now,
      jsonText(item.source || {}, {}),
      now,
      now,
      now,
    );
    return {
      id: number(row.id),
      threadId: row.thread_id ? number(row.thread_id) : null,
      changed: !previous || !previous.deleted_at,
    };
  }

  upsertPerson(person) {
    const email = String(person.email || '').trim();
    const emailNorm = normalizeEmail(email);
    if (!emailNorm) return null;
    const now = this.now();
    return this.db.prepare(`
      INSERT INTO persons(email_norm, email, display_name, first_seen_at, last_seen_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(email_norm) DO UPDATE SET
        email = CASE WHEN excluded.email <> '' THEN excluded.email ELSE persons.email END,
        display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE persons.display_name END,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(emailNorm, email, person.name || '', now, now, now);
  }

  upsertThread(mailboxId, conversationId, subject, receivedAt) {
    const now = this.now();
    return this.db.prepare(`
      INSERT INTO threads(
        mailbox_id, conversation_id, normalized_subject,
        first_received_at, last_received_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(mailbox_id, conversation_id) DO UPDATE SET
        normalized_subject = CASE WHEN excluded.normalized_subject <> '' THEN excluded.normalized_subject ELSE threads.normalized_subject END,
        first_received_at = CASE
          WHEN threads.first_received_at IS NULL THEN excluded.first_received_at
          WHEN excluded.first_received_at IS NULL THEN threads.first_received_at
          ELSE MIN(threads.first_received_at, excluded.first_received_at)
        END,
        last_received_at = CASE
          WHEN threads.last_received_at IS NULL THEN excluded.last_received_at
          WHEN excluded.last_received_at IS NULL THEN threads.last_received_at
          ELSE MAX(threads.last_received_at, excluded.last_received_at)
        END,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(
      mailboxId,
      conversationId,
      normalizeSubject(subject),
      receivedAt || null,
      receivedAt || null,
      now,
      now,
    );
  }

  recomputeThread(threadId) {
    this.db.prepare(`
      UPDATE threads SET
        message_count = (SELECT COUNT(*) FROM messages WHERE thread_id = ? AND deleted_at IS NULL),
        first_received_at = (SELECT MIN(received_at) FROM messages WHERE thread_id = ? AND deleted_at IS NULL),
        last_received_at = (SELECT MAX(received_at) FROM messages WHERE thread_id = ? AND deleted_at IS NULL),
        updated_at = ?
      WHERE id = ?
    `).run(threadId, threadId, threadId, this.now(), threadId);
  }

  replaceRecipients(messageId, recipients) {
    this.db.prepare('DELETE FROM message_recipients WHERE message_id = ?').run(messageId);
    const insert = this.db.prepare(`
      INSERT INTO message_recipients(
        message_id, person_id, recipient_type, email_norm, email,
        display_name, ordinal, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // A message can name one address twice on the same line; the table keeps one row per type and address.
    const stored = new Set();
    recipients.forEach((recipient, index) => {
      const email = String(recipient.email || '').trim();
      const emailNorm = normalizeEmail(email);
      if (!emailNorm || !['to', 'cc', 'bcc', 'replyTo'].includes(recipient.type)) return;
      const key = `${recipient.type}\n${emailNorm}`;
      if (stored.has(key)) return;
      stored.add(key);
      const person = this.upsertPerson({ email, name: recipient.name || '' });
      insert.run(
        messageId,
        person?.id || null,
        recipient.type,
        emailNorm,
        email,
        recipient.name || '',
        Number.isInteger(recipient.ordinal) ? recipient.ordinal : index,
        this.now(),
      );
    });
  }

  replaceAttachments(messageId, attachments) {
    this.db.prepare('DELETE FROM attachments WHERE message_id = ?').run(messageId);
    const insert = this.db.prepare(`
      INSERT INTO attachments(
        message_id, graph_id, attachment_type, name, content_type,
        size_bytes, is_inline, content_id, last_modified_at,
        source_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    attachments.forEach((attachment, index) => {
      const graphId = String(attachment.graphId || `metadata-${index}`);
      const now = this.now();
      insert.run(
        messageId,
        graphId,
        attachment.type || '',
        attachment.name || '',
        attachment.contentType || '',
        Math.max(Number(attachment.size || 0), 0),
        attachment.isInline ? 1 : 0,
        attachment.contentId || '',
        attachment.modifiedAt || null,
        jsonText(attachment.source || {}, {}),
        now,
        now,
      );
    });
  }

  getRecentMessages(mailboxId, { limit = 25, includeDeleted = false } = {}) {
    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ? AND (? = 1 OR m.deleted_at IS NULL)
      ORDER BY COALESCE(m.received_at, m.sent_at, m.first_seen_at) DESC, m.id DESC
      LIMIT ?
    `).all(mailboxId, includeDeleted ? 1 : 0, boundedLimit(limit));
    if (!rows.length) return [];
    const recipientsByMessage = new Map();
    const recipientQuery = this.db.prepare(`
      SELECT * FROM message_recipients WHERE message_id = ? ORDER BY recipient_type, ordinal, id
    `);
    for (const row of rows) recipientsByMessage.set(row.id, recipientQuery.all(row.id));
    return rows.map((row) => rowToMessage(row, recipientsByMessage.get(row.id)));
  }

  countActiveMessagesByFolder(mailboxId) {
    const rows = this.db.prepare(`
      SELECT COALESCE(NULLIF(m.parent_folder_graph_id, ''), f.graph_id) AS graph_id, COUNT(*) AS count
      FROM messages m JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ? AND m.deleted_at IS NULL
      GROUP BY 1
    `).all(mailboxId);
    return new Map(rows.map(row => [row.graph_id, number(row.count)]));
  }

  countMessages(mailboxId, { includeDeleted = false } = {}) {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM messages
      WHERE mailbox_id = ? AND (? = 1 OR deleted_at IS NULL)
    `).get(mailboxId, includeDeleted ? 1 : 0);
    return number(row?.count);
  }

  getAllMessages(mailboxId, { includeDeleted = false } = {}) {
    return this.getRecentMessages(mailboxId, { limit: 500, includeDeleted });
  }

  getMailboxSenderAliases(mailboxId) {
    const rows = this.db.prepare(`
      SELECT DISTINCT m.sender_email, m.is_draft,
             f.display_name AS folder_display_name,
             f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ?
        AND m.deleted_at IS NULL
        AND TRIM(m.sender_email) <> ''
    `).all(mailboxId);
    const aliases = new Set();
    for (const row of rows) {
      const flags = folderFlags(row);
      if (flags.isOutgoing || Boolean(row.is_draft)) aliases.add(normalizeEmail(row.sender_email));
    }
    return [...aliases].filter(Boolean).sort();
  }

  getMessagePage(mailboxId, { limit = 250, offset = 0, includeDeleted = false } = {}) {
    const safeOffset = Number.isInteger(Number(offset)) && Number(offset) >= 0 ? Number(offset) : 0;
    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ? AND (? = 1 OR m.deleted_at IS NULL)
      ORDER BY m.id ASC
      LIMIT ? OFFSET ?
    `).all(mailboxId, includeDeleted ? 1 : 0, boundedLimit(limit, 250, 1000), safeOffset);
    if (!rows.length) return [];
    const recipientQuery = this.db.prepare(`
      SELECT * FROM message_recipients WHERE message_id = ? ORDER BY recipient_type, ordinal, id
    `);
    return rows.map((row) => rowToMessage(row, recipientQuery.all(row.id)));
  }

  getWorkLinkSourceSnapshot(mailboxId) {
    const rows = this.db.prepare(`
      SELECT * FROM messages WHERE mailbox_id = ? AND deleted_at IS NULL ORDER BY id ASC
    `).iterate(mailboxId);
    return workLinkSourceSnapshot(rows, rowToMessage);
  }

  messageIdsContaining(mailboxId, terms) {
    if (!terms.length) return [];
    // Same folding as the classifier, so a number typed in full-width characters is found too.
    const fold = (value) => String(value || '').normalize('NFKC').toLowerCase();
    const wanted = terms.map(fold);
    const ids = [];
    for (const row of this.db.prepare(`
      SELECT graph_id, subject, COALESCE(NULLIF(body_text, ''), body_preview) AS body FROM messages
      WHERE mailbox_id = ? AND deleted_at IS NULL ORDER BY id
    `).iterate(mailboxId)) {
      const text = `${fold(row.subject)}\n${fold(row.body)}`;
      if (wanted.some((term) => text.includes(term))) ids.push(row.graph_id);
    }
    return ids;
  }

  getMessagesNeedingPrecision(mailboxId, { limit = 250 } = {}) {
    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      LEFT JOIN precision_classifications pc ON pc.message_id = m.id
      WHERE m.mailbox_id = ?
        AND m.deleted_at IS NULL
        AND (pc.message_id IS NULL OR pc.updated_at < m.updated_at)
      ORDER BY m.id ASC
      LIMIT ?
    `).all(mailboxId, boundedLimit(limit, 250, 1000));
    if (!rows.length) return [];
    const recipientQuery = this.db.prepare(`
      SELECT * FROM message_recipients WHERE message_id = ? ORDER BY recipient_type, ordinal, id
    `);
    return rows.map((row) => rowToMessage(row, recipientQuery.all(row.id)));
  }

  getMessageRecord(mailboxId, graphId) {
    return this.db.prepare('SELECT * FROM messages WHERE mailbox_id = ? AND graph_id = ?')
      .get(mailboxId, graphId) || null;
  }

  getMessageByDatabaseId(mailboxId, databaseId) {
    const id = Number(databaseId);
    if (!Number.isInteger(id) || id < 1) return null;
    const row = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ? AND m.id = ? AND m.deleted_at IS NULL
    `).get(mailboxId, id);
    if (!row) return null;
    const recipients = this.db.prepare(`
      SELECT * FROM message_recipients
      WHERE message_id = ? ORDER BY recipient_type, ordinal, id
    `).all(row.id);
    return rowToMessage(row, recipients);
  }

  getMessage(mailboxId, graphId) {
    const row = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ? AND m.graph_id = ?
    `).get(mailboxId, graphId);
    if (!row) return null;
    const recipients = this.db.prepare(`
      SELECT * FROM message_recipients
      WHERE message_id = ? ORDER BY recipient_type, ordinal, id
    `).all(row.id);
    return rowToMessage(row, recipients);
  }

  listMessagesBySender(mailboxId, senderEmail, { limit = 200 } = {}) {
    const sender = normalizeEmail(senderEmail);
    if (!sender) return [];
    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ?
        AND m.deleted_at IS NULL
        AND lower(m.sender_email) = ?
      ORDER BY COALESCE(m.received_at, m.sent_at, m.first_seen_at) DESC, m.id DESC
      LIMIT ?
    `).all(mailboxId, sender, limit == null ? -1 : boundedLimit(limit, 200, 500));
    return rows.map((row) => rowToMessage(row, this.recipientsFor(row.id)));
  }

  listMessageIdsByRecipientEmail(mailboxId, email, { limit = 200 } = {}) {
    const address = normalizeEmail(email);
    if (!address) return [];
    return this.db.prepare(`
      SELECT m.graph_id
      FROM messages m
      JOIN message_recipients r ON r.message_id = m.id
      WHERE m.mailbox_id = ?
        AND m.deleted_at IS NULL
        AND r.recipient_type IN ('to', 'cc', 'bcc')
        AND r.email_norm = ?
      GROUP BY m.id
      ORDER BY COALESCE(m.received_at, m.sent_at, m.first_seen_at) DESC, m.id DESC
      LIMIT ?
    `).all(mailboxId, address, limit == null ? -1 : boundedLimit(limit, 200, 500)).map((row) => row.graph_id);
  }

  listSentMessages(mailboxId, { limit = 50, query = '' } = {}) {
    const q = String(query || '').trim().toLowerCase().replace(/[%_\\]/g, '');
    const like = q ? `%${q}%` : '';
    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ?
        AND m.deleted_at IS NULL
        AND m.is_draft = 0
        AND (
          lower(COALESCE(f.well_known_name, '')) IN ('sentitems', 'sent')
          OR lower(COALESCE(f.display_name, '')) IN ('보낸 편지함', '보낸메일함', '보낸 메일함', 'sent items', 'sent mail', 'sent')
        )
        AND (
          ? = ''
          OR lower(m.subject) LIKE ?
          OR lower(m.body_preview) LIKE ?
          OR EXISTS (
            SELECT 1 FROM message_recipients r
            WHERE r.message_id = m.id AND lower(r.email) LIKE ?
          )
        )
      ORDER BY COALESCE(m.sent_at, m.received_at, m.first_seen_at) DESC, m.id DESC
      LIMIT ?
    `).all(mailboxId, like, like, like, like, boundedLimit(limit, 50, 100));
    return rows.map((row) => rowToMessage(row, this.recipientsFor(row.id)));
  }

  listLatestSyncedMessages(mailboxId, { limit = 30 } = {}) {
    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
      FROM messages m
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE m.mailbox_id = ? AND m.deleted_at IS NULL
      ORDER BY m.first_seen_at DESC, m.id DESC
      LIMIT ?
    `).all(mailboxId, boundedLimit(limit, 30, 50));
    return rows.map((row) => rowToMessage(row, this.recipientsFor(row.id)));
  }

  listLlmCandidates(mailboxId, {
    limit = 8,
    provider = '',
    model = '',
    promptVersion = '',
    force = false,
  } = {}) {
    const context = this.getMetadata(`project.context.v1.${mailboxId}`, {});
    const registered = this.listProjects(mailboxId, { includeArchived: true }).map((project) => ({
      created: project.createdAt,
      terms: projectSearchTerms(project, context[project.id]?.parties),
    }));
    const rows = this.db.prepare(`
      SELECT m.graph_id
      FROM messages m
      LEFT JOIN precision_classifications pc ON pc.message_id = m.id
      LEFT JOIN precision_corrections c ON c.message_id = m.id
      WHERE m.mailbox_id = ?
        AND m.deleted_at IS NULL
        AND c.message_id IS NULL
        AND (pc.review_status IS NULL OR pc.review_status NOT IN ('corrected', 'confirmed'))
        AND (
          ? = 1
          OR NOT EXISTS (
            SELECT 1 FROM message_analysis a
            WHERE a.message_id = m.id
              AND a.provider = ?
              AND a.model = ?
              AND a.prompt_version = ?
              AND a.source IN ('ai', 'rules-fallback')
              -- A provider that could not run says nothing about the mail, so it is tried again.
              AND (COALESCE(a.error_code, '') = '' OR a.error_code IN (SELECT value FROM json_each(?))
                OR (a.error_code NOT IN (SELECT value FROM json_each(?)) AND NOT (a.updated_at <= ? AND a.created_at > ?)))
              -- Filter before LIMIT so unrelated newer mail cannot starve a related retry.
              AND (json_extract(pc.project_candidate_json, '$.choice') IS NOT 'new' OR NOT EXISTS (
                -- Keep the correlated row outside both loops, even for a complete miss.
                WITH signals AS MATERIALIZED (
                  SELECT project_signal(COALESCE(m.subject, '')) AS subject,
                    project_signal(COALESCE(NULLIF(m.body_text, ''), m.body_preview, '')) AS body,
                    project_signal(COALESCE(json_extract(pc.project_candidate_json, '$.label'), '')) AS label,
                    (SELECT group_concat(project_signal(att.name), '|')
                     FROM attachments att WHERE att.message_id = m.id) AS filenames,
                    -- Mirror llmContext: last four active predecessors in the first 500 thread rows.
                    (SELECT group_concat(project_signal(subject) || '|' || project_signal(preview), '|')
                     FROM (
                       SELECT COALESCE(t.subject, '') AS subject,
                         substr(COALESCE(NULLIF(t.body_preview, ''), t.body_text, ''), 1, 160) AS preview
                       FROM (
                         SELECT id, subject, body_preview, body_text, deleted_at, received_at,
                           COALESCE(received_at, sent_at, updated_at) AS stamp
                         FROM messages
                         WHERE thread_id = m.thread_id AND +mailbox_id = m.mailbox_id -- the plus keeps SQLite on the thread index
                         ORDER BY stamp, id LIMIT 500
                       ) t
                       WHERE t.id != m.id AND t.deleted_at IS NULL AND COALESCE(t.received_at, '') <= COALESCE(m.received_at, '')
                       ORDER BY t.stamp DESC, t.id DESC LIMIT 4
                     )) AS earlier
                )
                SELECT 1 FROM signals s
                CROSS JOIN json_each(?) p
                CROSS JOIN json_each(p.value, '$.terms') term
                WHERE json_extract(p.value, '$.created') > a.updated_at
                  AND (instr(s.subject, term.value) OR instr(s.body, term.value)
                    OR instr(s.label, term.value) OR instr(s.filenames, term.value) OR instr(s.earlier, term.value))
              ))
          )
        )
      -- Unread mail first, so one that keeps failing cannot hold back the rest.
      ORDER BY EXISTS (
        SELECT 1 FROM message_analysis failed
        WHERE failed.message_id = m.id AND failed.prompt_version = ? AND failed.error_code != ''
          AND failed.error_code NOT IN (SELECT value FROM json_each(?))
      ), m.first_seen_at DESC, m.id DESC
      LIMIT ?
    `).all(
      mailboxId,
      force ? 1 : 0,
      provider,
      model,
      promptVersion,
      REFUSED_ANSWERS,
      PROVIDER_OUTAGES,
      new Date(Date.parse(this.now()) - DAY_MS).toISOString(),
      new Date(Date.parse(this.now()) - 7 * DAY_MS).toISOString(),
      JSON.stringify(registered),
      promptVersion,
      REFUSED_ANSWERS,
      boundedLimit(limit, 8, 30),
    );
    return rows.map((row) => this.getMessage(mailboxId, row.graph_id)).filter(Boolean);
  }

  recipientsFor(messageId) {
    return this.db.prepare(`
      SELECT * FROM message_recipients
      WHERE message_id = ? ORDER BY recipient_type, ordinal, id
    `).all(messageId);
  }

  saveLearningPolicy(mailboxId, policy) {
    if (!policy?.policyKey || !policy.senderEmail) throw new Error('Learning policy requires a sender and template key.');
    if (!policy.overrides || !Object.keys(policy.overrides).length) {
      throw new Error('Learning policy requires at least one override.');
    }
    const scope = policy.scope == null || policy.scope === '' ? 'subject' : policy.scope;
    if (scope !== 'subject' && scope !== 'sender') {
      throw new Error('Learning policy scope must be subject or sender.');
    }
    if (scope === 'sender' && Array.isArray(policy.subjectTokens) && policy.subjectTokens.length > 0) {
      throw new Error('Sender-scope learning policy cannot carry subject tokens.');
    }
    const now = policy.savedAt || this.now();
    let savedId = 0;
    this.transaction(() => {
      const existing = this.db.prepare(`
        SELECT id, policy_version FROM precision_learning_policies
        WHERE mailbox_id = ? AND policy_key = ?
      `).get(mailboxId, policy.policyKey);
      const version = existing ? Number(existing.policy_version) + 1 : 1;
      this.db.prepare(`
        INSERT INTO precision_learning_policies(
          mailbox_id, policy_key, scope, sender_email, conversation_id, subject_template,
          subject_tokens_json, overrides_json, reason_code, note, source_graph_id,
          policy_version, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(mailbox_id, policy_key) DO UPDATE SET
          scope = excluded.scope,
          sender_email = excluded.sender_email,
          conversation_id = excluded.conversation_id,
          subject_template = excluded.subject_template,
          subject_tokens_json = excluded.subject_tokens_json,
          overrides_json = excluded.overrides_json,
          reason_code = excluded.reason_code,
          note = excluded.note,
          source_graph_id = excluded.source_graph_id,
          policy_version = excluded.policy_version,
          active = 1,
          updated_at = excluded.updated_at,
          scope = excluded.scope
      `).run(
        mailboxId,
        policy.policyKey,
        policy.scope ?? 'subject',
        policy.senderEmail,
        policy.conversationId || '',
        policy.subjectTemplate || '',
        jsonText(policy.subjectTokens, []),
        jsonText(policy.overrides, {}),
        policy.reasonCode || '',
        policy.note || '',
        policy.sourceGraphId || '',
        version,
        now,
        now,
      );
      const row = this.db.prepare(`
        SELECT id FROM precision_learning_policies WHERE mailbox_id = ? AND policy_key = ?
      `).get(mailboxId, policy.policyKey);
      savedId = row.id;
      this.db.prepare(`
        INSERT INTO precision_learning_policy_events(
          policy_id, mailbox_id, policy_version, overrides_json, source_graph_id, saved_at, scope
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        savedId,
        mailboxId,
        version,
        jsonText(policy.overrides, {}),
        policy.sourceGraphId || '',
        now,
        scope,
      );
      this.audit('precision.learning_policy.saved', {
        entityType: 'learning_policy',
        entityId: savedId,
        payload: {
          policyKey: policy.policyKey,
          version,
          scope,
          sourceGraphId: policy.sourceGraphId || '',
        },
      });
    });
    return this.getLearningPolicy(mailboxId, savedId);
  }

  getLearningPolicy(mailboxId, policyId) {
    const row = this.db.prepare(`
      SELECT * FROM precision_learning_policies WHERE mailbox_id = ? AND id = ?
    `).get(mailboxId, policyId);
    return learningPolicyRow(row);
  }

  listLearningPolicies(mailboxId) {
    return this.db.prepare(`
      SELECT * FROM precision_learning_policies
      WHERE mailbox_id = ? AND active = 1
      ORDER BY updated_at DESC, id DESC
    `).all(mailboxId).map(learningPolicyRow);
  }

  saveObservation(mailboxId, graphId, observation = {}) {
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) throw new Error(`Cannot save observation for unknown message: ${graphId}.`);
    const now = observation.createdAt || this.now();
    const reviewStatus = ['candidate', 'accepted', 'rejected', 'superseded'].includes(observation.reviewStatus)
      ? observation.reviewStatus
      : 'candidate';
    this.db.prepare(`
      INSERT INTO observations(
        message_id, observation_type, value_json, evidence_json, source, provider, model,
        prompt_version, confidence, review_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      message.id,
      observation.observationType || 'precision-classification',
      jsonText(observation.value, {}),
      jsonText(observation.evidence, []),
      observation.source || 'ai',
      observation.provider || '',
      observation.model || '',
      observation.promptVersion || '',
      Number.isFinite(Number(observation.confidence)) ? Number(observation.confidence) : null,
      reviewStatus,
      now,
      now,
    );
    return true;
  }

  getAcceptedPrecisionObservation(mailboxId, message, classification) {
    const row = this.db.prepare(`
      SELECT o.value_json FROM observations o
      JOIN messages m ON m.id = o.message_id
      WHERE m.mailbox_id = ? AND m.graph_id = ?
        AND o.observation_type = 'precision-classification'
        AND o.source = 'ai' AND o.review_status = 'accepted'
        AND o.provider = ? AND o.model = ? AND o.prompt_version = ? AND o.created_at = ?
      ORDER BY o.id DESC LIMIT 1
    `).get(mailboxId, message.id, classification.provider, classification.model,
      classification.promptVersion, classification.analyzedAt);
    const observation = parseJson(row?.value_json, null);
    return observation?.messageRevision === (message.changeKey || message.receivedAt || '') ? observation : null;
  }

  getAttachments(messageId) {
    return this.db.prepare('SELECT * FROM attachments WHERE message_id = ? ORDER BY id')
      .all(messageId)
      .map(attachmentRow);
  }

  getAttachmentsForMessage(mailboxId, graphId) {
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) return [];
    return this.getAttachments(message.id);
  }

  /** Projects decided for the same counterpart in other threads by a person or a rule. The model never learns from its own answers. */
  counterpartProjectHistory(mailboxId, message, { limit = 5 } = {}) {
    const addresses = [...new Set((message.isOutgoing
      ? (message.toRecipients || []).map((item) => item?.emailAddress?.address)
      : [message.from]).map((value) => String(value || '').trim().toLowerCase()).filter((value) => value.includes('@')))];
    if (!addresses.length) return [];
    const slots = addresses.map(() => '?').join(', ');
    return this.db.prepare(`
      SELECT p.id AS projectId, p.name AS name, COUNT(DISTINCT COALESCE(NULLIF(m.conversation_id, ''), m.graph_id)) AS threads,
        MAX(substr(m.received_at, 1, 10)) AS latest
      FROM precision_classifications pc
      JOIN messages m ON m.id = pc.message_id
      JOIN projects p ON p.id = pc.primary_project_id
      WHERE pc.mailbox_id = ? AND pc.project_resolution = 'confirmed' AND m.deleted_at IS NULL
        AND COALESCE(json_extract(pc.project_candidate_json, '$.source'), '') != ?
        AND m.graph_id != ? AND COALESCE(m.conversation_id, '') != ?
        AND (lower(m.sender_email) IN (${slots}) OR EXISTS (
          SELECT 1 FROM message_recipients r
          WHERE r.message_id = m.id AND r.recipient_type = 'to' AND r.email_norm IN (${slots})))
      GROUP BY p.id ORDER BY threads DESC, latest DESC, p.id LIMIT ?
    `).all(mailboxId, AI_PROJECT_SOURCE, message.id, message.conversationId || '-', ...addresses, ...addresses, boundedLimit(limit, 5, 10))
      .map((row) => ({ ...row }));
  }

  getThreadMessages(mailboxId, graphId, { limit = 100 } = {}) {
    const anchor = this.getMessageRecord(mailboxId, graphId);
    if (!anchor) return [];
    const bounded = boundedLimit(limit, 100, 500);
    const rows = anchor.conversation_id
      ? this.db.prepare(`
        SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
        FROM messages m
        LEFT JOIN mail_folders f ON f.id = m.folder_id
        WHERE m.mailbox_id = ? AND m.conversation_id = ?
        ORDER BY COALESCE(m.received_at, m.sent_at, m.updated_at) ASC, m.id ASC
        LIMIT ?
      `).all(mailboxId, anchor.conversation_id, bounded)
      : this.db.prepare(`
        SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name
        FROM messages m
        LEFT JOIN mail_folders f ON f.id = m.folder_id
        WHERE m.mailbox_id = ? AND m.thread_id = ?
        ORDER BY COALESCE(m.received_at, m.sent_at, m.updated_at) ASC, m.id ASC
        LIMIT ?
      `).all(mailboxId, anchor.thread_id, bounded);
    if (!rows.length) return [];
    const recipientQuery = this.db.prepare(`
      SELECT * FROM message_recipients WHERE message_id = ? ORDER BY recipient_type, ordinal, id
    `);
    return rows.map((row) => rowToMessage(row, recipientQuery.all(row.id)));
  }

  getMetadata(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM app_metadata WHERE key = ?').get(String(key || ''));
    if (!row) return fallback;
    return parseJson(row.value, row.value);
  }

  setMetadata(key, value) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) throw new Error('metadata key is required.');
    const serialized = typeof value === 'string' ? value : jsonText(value, null);
    const updatedAt = this.now();
    this.db.prepare(`
      INSERT INTO app_metadata(key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(cleanKey, serialized, updatedAt);
    return { key: cleanKey, value, updatedAt };
  }

  listProjects(mailboxId, { includeArchived = false } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM projects
      WHERE mailbox_id = ? AND (? = 1 OR status = 'active')
      ORDER BY normalized_name, id
    `).all(mailboxId, includeArchived ? 1 : 0);
    const context = this.getMetadata(`project.context.v1.${mailboxId}`, {});
    return rows.map((row) => {
      const period = context[row.id]?.period;
      return period ? { ...projectRow(row), period } : projectRow(row);
    });
  }

  getProject(mailboxId, projectId) {
    const row = this.db.prepare('SELECT * FROM projects WHERE mailbox_id = ? AND id = ?')
      .get(mailboxId, Number(projectId));
    return projectRow(row);
  }

  syncNotionProjectKeys(mailboxId, notionProjects, { apply = false } = {}) {
    const sync = () => {
      const key = `notion.project-key-bindings.v1.${mailboxId}`;
      const bindings = this.getMetadata(key, {});
      const existing = this.listProjects(mailboxId, { includeArchived: true });
      const plans = planNotionProjectSync(notionProjects, existing, bindings);
      const report = plans.map(({ action, sourceId, projectKey, existing: project }) => ({
        action, sourceId, projectKey: projectKey ?? project?.projectKey ?? null, projectId: project?.id ?? null,
      }));
      // Validate the full batch during preview, including name and alias collisions.
      const registrations = [];
      for (const plan of plans.filter(({ action }) => action === 'create')) {
        const registration = planProjectRegistration({ name: plan.name, projectKey: plan.projectKey,
          createdBy: 'import' }, [...existing, ...registrations.map((item) => item.project)]);
        if (registration.action !== 'create') throw new Error('Notion sync requires a new project key.');
        registrations.push(registration);
      }
      if (apply !== true) return { applied: false, projects: report };
      let newProjects = 0;
      let bindingsChanged = false;
      for (const [index, plan] of plans.entries()) {
        if (plan.action === 'skip') continue;
        let project = plan.existing;
        if (plan.action === 'create') {
          project = this.saveProjectRegistration(mailboxId, registrations[newProjects++]);
        }
        if (plan.action === 'update_key') {
          this.db.prepare('UPDATE projects SET project_key = ?, updated_at = ? WHERE mailbox_id = ? AND id = ?')
            .run(plan.projectKey, this.now(), mailboxId, project.id);
          this.audit('project.key_synced', { entityType: 'project', entityId: project.id,
            payload: { sourceId: plan.sourceId, previousKey: project.projectKey, projectKey: plan.projectKey } });
        }
        if (bindings[plan.sourceId] !== project.id) {
          bindings[plan.sourceId] = project.id;
          bindingsChanged = true;
        }
        report[index].projectId = project.id;
      }
      if (bindingsChanged) this.setMetadata(key, bindings);
      return { applied: true, projects: report };
    };
    if (!Number.isSafeInteger(mailboxId) || !this.db.prepare('SELECT id FROM mailboxes WHERE id = ?').get(mailboxId)) {
      throw new Error('Notion project sync requires an existing mailbox.');
    }
    return apply === true ? this.transaction(sync) : sync();
  }

  createProject(mailboxId, {
    name,
    projectKey = '',
    aliases = [],
    status = 'active',
    createdBy = 'user',
  } = {}) {
    return this.transaction(() => this.saveProjectRegistration(mailboxId,
      planProjectRegistration({ name, projectKey, aliases, status, createdBy },
        this.listProjects(mailboxId, { includeArchived: true }))));
  }

  importProjects(mailboxId, rows) {
    return this.transaction(() => {
      const { plans } = planProjectBatch(rows, this.listProjects(mailboxId, { includeArchived: true }));
      // Vacate changed names only within this transaction: SQLite UNIQUE is immediate.
      const token = randomUUID();
      for (const plan of plans.filter((item) => item.action === 'update')) {
        this.db.prepare('UPDATE projects SET normalized_name = ? WHERE mailbox_id = ? AND id = ?')
          .run(`__import_${token}_${plan.existing.id}`, mailboxId, plan.existing.id);
      }
      return plans.map((plan) => this.saveProjectRegistration(mailboxId, plan));
    });
  }

  saveProjectRegistration(mailboxId, plan) {
    const { name: cleanName, normalizedName, aliases: cleanAliases, projectKey: key } = plan.project;
    const { status, createdBy } = plan.project;
    if (plan.action === 'unchanged') return plan.existing;
    const now = this.now();
    if (plan.action === 'update') {
      this.db.prepare(`
        UPDATE projects SET name = ?, normalized_name = ?, aliases_json = ?, status = ?, updated_at = ?
        WHERE mailbox_id = ? AND id = ?
      `).run(cleanName, normalizedName, jsonText(cleanAliases, []), status, now, mailboxId, plan.existing.id);
      this.audit('project.updated', {
        entityType: 'project', entityId: plan.existing.id,
        payload: { projectKey: key, name: cleanName, aliases: cleanAliases,
          previousStatus: plan.existing.status, status },
      });
      return this.getProject(mailboxId, plan.existing.id);
    }
    const result = this.db.prepare(`
      INSERT INTO projects(
        mailbox_id, project_key, name, normalized_name, aliases_json,
        status, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      mailboxId,
      key,
      cleanName,
      normalizedName,
      jsonText(cleanAliases, []),
      status,
      createdBy,
      now,
      now,
    );
    this.audit('project.created', {
      entityType: 'project',
      entityId: result.lastInsertRowid,
      payload: { projectKey: key, name: cleanName, aliases: cleanAliases, status },
    });
    return this.getProject(mailboxId, result.lastInsertRowid);
  }

  getPrecisionCorrection(mailboxId, graphId) {
    const row = this.db.prepare(`
      SELECT c.* FROM precision_corrections c
      JOIN messages m ON m.id = c.message_id
      WHERE m.mailbox_id = ? AND m.graph_id = ?
    `).get(mailboxId, graphId);
    if (!row) return null;
    return {
      messageId: graphId,
      overrides: parseJson(row.overrides_json, {}),
      reasonCode: row.reason_code,
      note: row.note,
      savedAt: row.saved_at,
      updatedAt: row.updated_at,
    };
  }

  savePrecisionCorrection(mailboxId, graphId, correction) {
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) throw new Error(`Cannot save precision correction for unknown message: ${graphId}.`);
    const overrides = correction?.overrides && typeof correction.overrides === 'object'
      ? correction.overrides
      : {};
    if (!Object.keys(overrides).length) throw new Error('Precision correction requires at least one override.');
    const savedAt = correction.savedAt || this.now();
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO precision_corrections(
          message_id, mailbox_id, overrides_json, reason_code, note, saved_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          overrides_json = excluded.overrides_json,
          reason_code = excluded.reason_code,
          note = excluded.note,
          saved_at = excluded.saved_at,
          updated_at = excluded.updated_at
      `).run(
        message.id,
        mailboxId,
        jsonText(overrides, {}),
        correction.reasonCode || '',
        correction.note || '',
        savedAt,
        this.now(),
      );
      this.db.prepare(`
        INSERT INTO precision_correction_events(
          message_id, mailbox_id, overrides_json, reason_code, note, saved_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        message.id,
        mailboxId,
        jsonText(overrides, {}),
        correction.reasonCode || '',
        correction.note || '',
        savedAt,
      );
      this.audit('precision.correction.saved', {
        entityType: 'message',
        entityId: graphId,
        payload: { fields: Object.keys(overrides), reasonCode: correction.reasonCode || '' },
      });
    });
    return this.getPrecisionCorrection(mailboxId, graphId);
  }

  getPrecisionClassification(mailboxId, graphId) {
    const row = this.db.prepare(`
      SELECT pc.*, m.graph_id, p.name AS project_name, p.project_key
      FROM precision_classifications pc
      JOIN messages m ON m.id = pc.message_id
      LEFT JOIN projects p ON p.id = pc.primary_project_id
      WHERE m.mailbox_id = ? AND m.graph_id = ?
    `).get(mailboxId, graphId);
    return precisionRow(row);
  }

  getPrecisionClassificationMap(mailboxId) {
    const rows = this.db.prepare(`
      SELECT pc.*, m.graph_id, p.name AS project_name, p.project_key
      FROM precision_classifications pc
      JOIN messages m ON m.id = pc.message_id
      LEFT JOIN projects p ON p.id = pc.primary_project_id
      WHERE m.mailbox_id = ?
      ORDER BY pc.updated_at DESC
    `).all(mailboxId);
    return Object.fromEntries(rows.map((row) => [row.graph_id, precisionRow(row)]));
  }

  updatePrecisionProjectResolution(mailboxId, graphId, project) {
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) throw new Error(`Cannot update project resolution for unknown message: ${graphId}.`);
    if (!PRECISION_PROJECT_RESOLUTIONS.has(project.projectResolution)) throw new Error('Invalid project resolution.');
    if (!['auto', 'review_required', 'confirmed', 'corrected'].includes(project.reviewStatus)) throw new Error('Invalid review status.');
    return this.transaction(() => {
      const before = this.db.prepare(`
        SELECT primary_project_id, project_resolution, project_candidate_json, review_status,
          evidence_json, confidence_json, review_reasons_json
        FROM precision_classifications WHERE mailbox_id = ? AND message_id = ?
      `).get(mailboxId, message.id);
      // Project maintenance must not initialize or rerun work/AI classification.
      if (!before) return false;
      const after = { primary_project_id: project.primaryProjectId ?? null,
        project_resolution: project.projectResolution, project_candidate_json: jsonText(project.projectCandidate, {}),
        review_status: project.reviewStatus, evidence_json: before.evidence_json,
        confidence_json: before.confidence_json, review_reasons_json: before.review_reasons_json };
      const mergeProject = (raw, value) => {
        const parsed = parseJson(raw, {});
        return jsonText(parsed.project, null) === jsonText(value, null) ? raw
          : this.db.prepare('SELECT json_set(?, \'$.project\', json(?)) AS value').get(raw, jsonText(value, null)).value;
      };
      if (Object.hasOwn(project, 'projectEvidence')) after.evidence_json = mergeProject(before.evidence_json, project.projectEvidence);
      if (Object.hasOwn(project, 'projectConfidence')) after.confidence_json = mergeProject(before.confidence_json, project.projectConfidence);
      if (Object.hasOwn(project, 'projectReviewReasons')) {
        if (!project.projectReviewReasons.every((reason) => PROJECT_REVIEW_REASONS.includes(reason))) throw new Error('Invalid project review reason.');
        const previousReasons = parseJson(before.review_reasons_json, []);
        const current = previousReasons.filter((reason) => PROJECT_REVIEW_REASONS.includes(reason)).sort();
        const next = [...new Set(project.projectReviewReasons)];
        if (jsonText(current, []) !== jsonText([...next].sort(), [])) {
          after.review_reasons_json = jsonText([
            ...previousReasons.filter((reason) => !PROJECT_REVIEW_REASONS.includes(reason)), ...next,
          ], []);
        }
      }
      const changedFields = Object.keys(after).filter((field) => before[field] !== after[field]);
      if (!changedFields.length) return false;
      if (project.primaryProjectId != null) {
        const primary = this.getProject(mailboxId, project.primaryProjectId);
        if (!primary || primary.status !== 'active') throw new Error('Primary project must reference an active project in the same mailbox.');
      }
      this.db.prepare(`
        UPDATE precision_classifications SET ${changedFields.map((field) => `${field} = ?`).join(', ')}
        WHERE mailbox_id = ? AND message_id = ?
      `).run(...changedFields.map((field) => after[field]), mailboxId, message.id);
      this.audit('precision.project_reclassified', {
        entityType: 'message', entityId: graphId, payload: { mailboxId, before, after },
      });
      return true;
    });
  }

  savePrecisionClassification(mailboxId, graphId, classification) {
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) throw new Error(`Cannot save precision classification for unknown message: ${graphId}.`);
    if (!PRECISION_WORK_STATES.has(classification.workState)) throw new Error('Invalid precision work state.');
    if (!PRECISION_NEXT_ACTORS.has(classification.nextActor)) throw new Error('Invalid precision next actor.');
    if (!PRECISION_PRIORITIES.has(classification.priority)) throw new Error('Invalid precision priority.');
    if (!PRECISION_PROJECT_RESOLUTIONS.has(classification.projectResolution)) throw new Error('Invalid project resolution.');
    if (!PRECISION_DUE.has(classification.duePrecision || 'none')) throw new Error('Invalid due precision.');
    if (classification.primaryProjectId != null) {
      const project = this.getProject(mailboxId, classification.primaryProjectId);
      // Mail about finished work belongs to its closed project: an AI decision may say so, and a project that
      // closes later keeps the mail a person already filed there.
      const closedWork = project?.status === 'archived' && (isAiProjectDecision(classification) || Boolean(this.db.prepare(`
        SELECT 1 FROM precision_classifications WHERE message_id = ? AND primary_project_id = ?
        UNION ALL SELECT 1 FROM precision_corrections WHERE message_id = ? AND json_extract(overrides_json, '$.primaryProjectId') = ?
      `).get(message.id, project.id, message.id, project.id)));
      if (!project || (project.status !== 'active' && !closedWork)) {
        throw new Error('Primary project must reference an active project in the same mailbox.');
      }
    }
    const fingerprint = String(classification.fingerprint || digest(jsonText(classification, {})));
    const existing = this.db.prepare('SELECT fingerprint FROM precision_classifications WHERE message_id = ?')
      .get(message.id);
    const now = this.now();
    const analyzedAt = classification.analyzedAt || now;
    const snapshot = {
      ...classification,
      fingerprint,
      messageId: graphId,
    };
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO precision_classifications(
          message_id, mailbox_id, work_state, next_actor, priority,
          due_text, due_at, due_precision, primary_project_id, project_resolution,
          project_candidate_json, signals_json, evidence_json, confidence_json,
          review_reasons_json, source, provider, model, prompt_version,
          review_status, fingerprint, analyzed_at, corrected_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          mailbox_id = excluded.mailbox_id,
          work_state = excluded.work_state,
          next_actor = excluded.next_actor,
          priority = excluded.priority,
          due_text = excluded.due_text,
          due_at = excluded.due_at,
          due_precision = excluded.due_precision,
          primary_project_id = excluded.primary_project_id,
          project_resolution = excluded.project_resolution,
          project_candidate_json = excluded.project_candidate_json,
          signals_json = excluded.signals_json,
          evidence_json = excluded.evidence_json,
          confidence_json = excluded.confidence_json,
          review_reasons_json = excluded.review_reasons_json,
          source = excluded.source,
          provider = excluded.provider,
          model = excluded.model,
          prompt_version = excluded.prompt_version,
          review_status = excluded.review_status,
          fingerprint = excluded.fingerprint,
          analyzed_at = excluded.analyzed_at,
          corrected_at = excluded.corrected_at,
          updated_at = excluded.updated_at
      `).run(
        message.id,
        mailboxId,
        classification.workState,
        classification.nextActor,
        classification.priority,
        classification.dueText || '',
        classification.dueAt || null,
        classification.duePrecision || 'none',
        classification.primaryProjectId || null,
        classification.projectResolution,
        jsonText(classification.projectCandidate, {}),
        jsonText(classification.signals, []),
        jsonText(classification.evidence, {}),
        jsonText(classification.confidence, {}),
        jsonText(classification.reviewReasons, []),
        classification.source || 'rules',
        classification.provider || 'rules',
        classification.model || '',
        classification.promptVersion || '',
        classification.reviewStatus || 'auto',
        fingerprint,
        analyzedAt,
        classification.correctedAt || null,
        now,
        now,
      );
      if (!existing || existing.fingerprint !== fingerprint) {
        this.db.prepare(`
          INSERT OR IGNORE INTO precision_classification_events(
            message_id, mailbox_id, fingerprint, work_state, next_actor,
            priority, due_text, due_at, primary_project_id, project_resolution,
            snapshot_json, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          message.id,
          mailboxId,
          fingerprint,
          classification.workState,
          classification.nextActor,
          classification.priority,
          classification.dueText || '',
          classification.dueAt || null,
          classification.primaryProjectId || null,
          classification.projectResolution,
          jsonText(snapshot, {}),
          classification.source || 'rules',
          now,
        );
      }
    });
    return this.getPrecisionClassification(mailboxId, graphId);
  }

  getPrecisionEvents(mailboxId, graphId, { limit = 50 } = {}) {
    return this.db.prepare(`
      SELECT e.* FROM precision_classification_events e
      JOIN messages m ON m.id = e.message_id
      WHERE m.mailbox_id = ? AND m.graph_id = ?
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ?
    `).all(mailboxId, graphId, boundedLimit(limit, 25, 200)).map((row) => ({
      id: number(row.id),
      fingerprint: row.fingerprint,
      workState: row.work_state,
      nextActor: row.next_actor,
      priority: row.priority,
      dueText: row.due_text,
      dueAt: row.due_at || null,
      primaryProjectId: row.primary_project_id == null ? null : number(row.primary_project_id),
      projectResolution: row.project_resolution,
      source: row.source,
      snapshot: parseJson(row.snapshot_json, {}),
      createdAt: row.created_at,
    }));
  }

  precisionSummary(mailboxId) {
    const rows = this.db.prepare(`
      SELECT work_state, next_actor, priority, project_resolution, review_status, COUNT(*) AS count
      FROM precision_classifications
      WHERE mailbox_id = ?
      GROUP BY work_state, next_actor, priority, project_resolution, review_status
    `).all(mailboxId);
    const result = {
      total: 0,
      states: Object.fromEntries([...PRECISION_WORK_STATES].map((value) => [value, 0])),
      actors: Object.fromEntries([...PRECISION_NEXT_ACTORS].map((value) => [value, 0])),
      priorities: Object.fromEntries([...PRECISION_PRIORITIES].map((value) => [value, 0])),
      projectResolution: Object.fromEntries([...PRECISION_PROJECT_RESOLUTIONS].map((value) => [value, 0])),
      reviewRequired: 0,
      corrected: 0,
    };
    for (const row of rows) {
      const count = number(row.count);
      result.total += count;
      result.states[row.work_state] += count;
      result.actors[row.next_actor] += count;
      result.priorities[row.priority] += count;
      result.projectResolution[row.project_resolution] += count;
      if (row.review_status === 'review_required') result.reviewRequired += count;
      if (row.review_status === 'corrected') result.corrected += count;
    }
    return result;
  }

  intelligentSearch(mailboxId, parsedQuery, { limit = 25 } = {}) {
    const filters = parsedQuery?.filters || {};
    const residualTokens = tokenizeIntelligentSearchText(parsedQuery?.residualText);
    const searchPlan = parsedQuery?.searchPlan || {};
    const softTokens = Array.isArray(searchPlan.softTokens) && searchPlan.softTokens.length
      ? searchPlan.softTokens
      : residualTokens;
    if (searchPlan.fallbackPolicy?.failClosed) return [];
    const coverageMode = parsedQuery?.searchMode === 'coverage';
    const clauses = [
      'm.mailbox_id = ?',
      'm.deleted_at IS NULL',
      `NOT (
        LOWER(COALESCE(f.well_known_name, '')) IN ('deleteditems', 'junkemail')
        OR LOWER(COALESCE(f.display_name, '')) IN ('지운 편지함', '삭제된 항목', '휴지통', '정크 메일', '스팸')
      )`,
    ];
    const params = [mailboxId];
    const joins = [];
    let rankSelect = '0 AS rank';
    let semanticRank = '';
    const ftsTokens = filters.semanticIntent === 'hci_license_incident' ? [] : softTokens;
    if (ftsTokens.length) {
      const operator = coverageMode || parsedQuery?.residualOperator === 'OR' ? ' OR ' : ' AND ';
      const ftsQuery = ftsTokens.slice(0, 12)
        .map((token) => `"${token.replace(/"/g, '""')}"*`)
        .join(operator);
      joins.push('JOIN message_fts ON message_fts.rowid = m.id');
      clauses.push('message_fts MATCH ?');
      params.push(ftsQuery);
      rankSelect = 'bm25(message_fts) AS rank';
    }

    const appendIn = (column, values) => {
      if (!Array.isArray(values) || !values.length) return;
      clauses.push(`${column} IN (${values.map(() => '?').join(', ')})`);
      params.push(...values);
    };
    appendIn('pc.work_state', filters.workStates);
    appendIn('pc.next_actor', filters.nextActors);
    appendIn('pc.priority', filters.priorities);
    appendIn('pc.project_resolution', filters.projectResolution);

    const subjectText = 'LOWER(COALESCE(m.subject, \'\'))';
    const bodyText = 'LOWER(COALESCE(NULLIF(m.body_text, \'\'), m.body_preview, \'\'))';
    const previewText = 'LOWER(COALESCE(m.body_preview, \'\'))';
    const stateEvidenceText = 'LOWER(COALESCE(json_extract(pc.evidence_json, \'$.workState.exactText\'), \'\'))';
    const searchableCurrentText = `(${subjectText} || ' ' || ${bodyText} || ' ' || ${stateEvidenceText})`;
    const indexedSearchText = `(${searchableCurrentText} || ' ' || COALESCE(m.sender_email, '') || ' ' || COALESCE(m.sender_name, ''))`;
    const strictCurrentText = `(${subjectText} || ' ' || ${previewText} || ' ' || ${stateEvidenceText})`;
    const softMatchTerms = softTokens.slice(0, 12).map((token) => (
      `CASE WHEN ${indexedSearchText} LIKE ${sqlLiteral(`%${String(token).toLowerCase()}%`)} THEN 1 ELSE 0 END`
    ));
    const matchedSoftCountSelect = softMatchTerms.length ? `(${softMatchTerms.join(' + ')})` : '0';
    const hardAnchorKinds = [];
    for (const anchor of searchPlan.hardAnchors || []) {
      if (anchor.kind === 'due_date') hardAnchorKinds.push(anchor.kind);
      if (anchor.kind === 'external_actor') hardAnchorKinds.push(anchor.kind);
      if (anchor.kind === 'project') hardAnchorKinds.push(anchor.kind);
      if (anchor.kind === 'identifier') {
        clauses.push(`intelligent_identifier_matches(${indexedSearchText}, ?) = 1`);
        params.push(String(anchor.value));
        hardAnchorKinds.push(anchor.kind);
      }
      if (anchor.kind === 'sender_address') {
        clauses.push('intelligent_normalize_email(m.sender_email) = ?');
        params.push(normalizeEmail(anchor.value));
        hardAnchorKinds.push(anchor.kind);
      }
      if (anchor.kind === 'security_remote_session') {
        const groupClause = (text, tokens) => `(${tokens.map((token) => `${text} LIKE ${sqlLiteral(`%${String(token).toLowerCase()}%`)}`).join(' OR ')})`;
        const security = groupClause(strictCurrentText, anchor.groups[0] || []);
        const remote = groupClause(strictCurrentText, anchor.groups[1] || []);
        const outage = groupClause(strictCurrentText, ['장애', '중단', 'outage']);
        const strictIssue = `(${security} OR ${outage})`;
        const strictMatch = anchor.requiresAllIssueTerms
          ? `(${remote} AND ${security} AND ${outage})`
          : `(${remote} AND ${strictIssue})`;
        const bodySecurity = groupClause(bodyText, anchor.groups[0] || []);
        const bodyRemote = groupClause(bodyText, anchor.groups[1] || []);
        const bodyOutage = groupClause(bodyText, ['장애', '중단', 'outage']);
        const bodyIssue = `(${bodySecurity} OR ${bodyOutage})`;
        const bodyMatch = anchor.requiresAllIssueTerms
          ? `(${bodyRemote} AND ${bodySecurity} AND ${bodyOutage})`
          : `(${bodyRemote} AND ${bodyIssue})`;
        const minimumCoverage = Number(searchPlan.fallbackPolicy?.minimumCoverage || 0);
        const supplementedMatch = coverageMode && minimumCoverage > 0
          ? `(( ${remote} OR ${strictIssue} ) AND ${bodyMatch} AND ${matchedSoftCountSelect} >= ${minimumCoverage})`
          : '0';
        clauses.push(`(${strictMatch} OR ${supplementedMatch})`);
        hardAnchorKinds.push(anchor.kind);
      }
    }
    if (filters.semanticIntent === 'completed_support_ticket') {
      clauses.push('pc.work_state = \'completed\'');
      clauses.push(`(${searchableCurrentText} LIKE '%patch%' OR ${searchableCurrentText} LIKE '%패치%' OR ${searchableCurrentText} LIKE '%kernel%')`);
      clauses.push(`(${searchableCurrentText} LIKE '%ticket%' OR ${searchableCurrentText} LIKE '%티켓%' OR ${searchableCurrentText} LIKE '%case%')`);
      semanticRank = `CASE WHEN ${subjectText} LIKE '%patch%' AND (${subjectText} LIKE '%ticket%' OR ${subjectText} LIKE '%티켓%') THEN 0 ELSE 1 END,`;
    } else if (filters.semanticIntent === 'hci_license_incident') {
      clauses.push(`${searchableCurrentText} LIKE '%hci%'`);
      clauses.push(`(${searchableCurrentText} LIKE '%license%' OR ${searchableCurrentText} LIKE '%라이선스%' OR ${searchableCurrentText} LIKE '%라이센스%')`);
      clauses.push(`(
        ${searchableCurrentText} LIKE '%장애%'
        OR ${searchableCurrentText} LIKE '%오류%'
        OR ${searchableCurrentText} LIKE '%중단%'
        OR ${searchableCurrentText} LIKE '%동작하지%'
        OR ${searchableCurrentText} LIKE '%issue%'
        OR ${searchableCurrentText} LIKE '%problem%'
        OR ${searchableCurrentText} LIKE '%incident%'
        OR ${searchableCurrentText} LIKE '%outage%'
        OR ${searchableCurrentText} LIKE '%failed%'
        OR ${searchableCurrentText} LIKE '%expired%'
      )`);
      semanticRank = `CASE WHEN ${stateEvidenceText} LIKE '%hci%' OR ${subjectText} LIKE '%hci%' THEN 0 ELSE 1 END,`;
    } else if (filters.semanticIntent === 'completed_sangfor_support') {
      clauses.push('pc.work_state = \'completed\'');
      clauses.push(`${strictCurrentText} LIKE '%sangfor%'`);
      clauses.push(`(
        ${strictCurrentText} LIKE '%support%'
        OR ${strictCurrentText} LIKE '%ticket%'
        OR ${strictCurrentText} LIKE '%case%'
        OR ${strictCurrentText} LIKE '%지원%'
        OR ${strictCurrentText} LIKE '%문의%'
      )`);
      semanticRank = `CASE WHEN ${subjectText} LIKE '%sangfor%' AND (${subjectText} LIKE '%support%' OR ${subjectText} LIKE '%ticket%' OR ${subjectText} LIKE '%지원%' OR ${subjectText} LIKE '%문의%') THEN 0 ELSE 1 END,`;
    } else if (filters.semanticIntent === 'waiting_license_reply') {
      clauses.push('pc.work_state = \'waiting\'');
      clauses.push('pc.next_actor = \'external_party\'');
      clauses.push(`(
        ${strictCurrentText} LIKE '%license%'
        OR ${strictCurrentText} LIKE '%licence%'
        OR ${strictCurrentText} LIKE '%라이선스%'
        OR ${strictCurrentText} LIKE '%라이센스%'
      )`);
      semanticRank = `CASE WHEN ${subjectText} LIKE '%license%' OR ${subjectText} LIKE '%라이선스%' OR ${subjectText} LIKE '%라이센스%' THEN 0 ELSE 1 END,`;
    } else if (filters.semanticIntent === 'tax_invoice_review') {
      clauses.push('pc.work_state = \'review_required\'');
      clauses.push(`(
        ${subjectText} LIKE '%세금계산서%'
        OR ${subjectText} LIKE '%tax invoice%'
        OR ${stateEvidenceText} LIKE '%세금계산서%'
        OR ${stateEvidenceText} LIKE '%tax invoice%'
      )`);
      semanticRank = `CASE WHEN ${subjectText} LIKE '%세금계산서%' OR ${subjectText} LIKE '%tax invoice%' THEN 0 ELSE 1 END,`;
    } else if (filters.semanticIntent === 'service_deactivation' || filters.semanticIntent === 'confluence_deactivation') {
      clauses.push('pc.work_state = \'action_required\'');
      clauses.push('pc.next_actor = \'me\'');
      if (filters.semanticIntent === 'confluence_deactivation') {
        clauses.push(`${strictCurrentText} LIKE '%confluence%'`);
      }
      clauses.push(`(
        ${strictCurrentText} LIKE '%confluence%'
        OR ${strictCurrentText} LIKE '%subscription%'
        OR ${strictCurrentText} LIKE '%workspace%'
        OR ${strictCurrentText} LIKE '%account%'
        OR ${strictCurrentText} LIKE '%service%'
        OR ${strictCurrentText} LIKE '%서비스%'
        OR ${strictCurrentText} LIKE '%계정%'
        OR ${strictCurrentText} LIKE '%구독%'
      )`);
      clauses.push(`(
        ${strictCurrentText} LIKE '%deactivat%'
        OR ${strictCurrentText} LIKE '%inactive%'
        OR ${strictCurrentText} LIKE '%suspend%'
        OR ${strictCurrentText} LIKE '%비활성화%'
        OR ${strictCurrentText} LIKE '%해지%'
        OR ${strictCurrentText} LIKE '%중지%'
      )`);
      semanticRank = `CASE WHEN ${subjectText} LIKE '%confluence%' THEN 0 ELSE 1 END,`;
    } else if (filters.semanticIntent === 'shared_access_verification') {
      clauses.push('pc.work_state = \'action_required\'');
      clauses.push('pc.next_actor = \'me\'');
      clauses.push(`(
        ${strictCurrentText} LIKE '%shared folder%'
        OR ${strictCurrentText} LIKE '%shared file%'
        OR ${strictCurrentText} LIKE '%공유 폴더%'
        OR ${strictCurrentText} LIKE '%공유 파일%'
      )`);
      clauses.push(`(
        ${strictCurrentText} LIKE '%verify%'
        OR ${strictCurrentText} LIKE '%verification%'
        OR ${strictCurrentText} LIKE '%인증%'
      )`);
      semanticRank = `CASE WHEN ${subjectText} LIKE '%shared%' OR ${subjectText} LIKE '%공유%' THEN 0 ELSE 1 END,`;
    } else if (filters.semanticIntent === 'sangfor_iag') {
      clauses.push(`(
        (${subjectText} LIKE '%sangfor%' AND ${subjectText} LIKE '%iag%')
        OR (${previewText} LIKE '%sangfor%' AND ${previewText} LIKE '%iag%')
        OR (${stateEvidenceText} LIKE '%sangfor%' AND ${stateEvidenceText} LIKE '%iag%')
      )`);
      semanticRank = `CASE WHEN ${subjectText} LIKE '%sangfor%' AND ${subjectText} LIKE '%iag%' THEN 0 ELSE 1 END,`;
    }

    if (filters.reviewOnly && /계약|contract|유지보수|maintenance/i.test(parsedQuery.originalQuery || '')) {
      const reviewContractText = `(${subjectText} || ' ' || ${previewText} || ' ' || ${stateEvidenceText})`;
      semanticRank = `CASE WHEN ${reviewContractText} LIKE '%유지보수%' OR ${reviewContractText} LIKE '%maintenance%' THEN 0 WHEN ${reviewContractText} LIKE '%계약%' OR ${reviewContractText} LIKE '%contract%' THEN 1 ELSE 2 END,${semanticRank}`;
    }

    const hasDueRange = Boolean(
      filters.dueRange
      && Object.keys(filters.dueRange).length
    );
    const highSignalSearch = (filters.signals || []).some((signal) => [
      'quotation_contract',
      'incident_security',
      'approval',
      'schedule',
    ].includes(signal));
    const actionableSearch = (filters.workStates || []).some((state) => [
      'action_required',
      'decision_required',
      'waiting',
    ].includes(state));
    if (highSignalSearch || actionableSearch || hasDueRange) {
      clauses.push('(m.is_promotional = 0 OR pc.review_status = \'corrected\')');
    }
    let incidentRank = '';
    if (filters.lexicalIncidentSearch) {
      clauses.push('m.is_promotional = 0');
      clauses.push('LOWER(COALESCE(f.display_name, \'\')) NOT LIKE \'%세금계산서%\'');
      const signalMatch = 'EXISTS (SELECT 1 FROM json_each(pc.signals_json) WHERE json_each.value = \'incident_security\')';
      const subject = 'LOWER(COALESCE(m.subject, \'\'))';
      const evidence = 'LOWER(COALESCE(json_extract(pc.evidence_json, \'$.workState.exactText\'), \'\'))';
      const kind = String(filters.lexicalIncidentKind || '').toLowerCase();
      if (kind === '보안' || kind === 'security') {
        const strongSubject = `(${subject} LIKE '%보안%' OR ${subject} LIKE '%security%' OR ${subject} LIKE '%침해%' OR ${subject} LIKE '%해킹%' OR ${subject} LIKE '%랜섬웨어%' OR ${subject} LIKE '%취약점%' OR ${subject} LIKE '%breach%' OR ${subject} LIKE '%malware%')`;
        const strongEvidence = `(${evidence} LIKE '%보안%' OR ${evidence} LIKE '%security%' OR ${evidence} LIKE '%침해%' OR ${evidence} LIKE '%해킹%' OR ${evidence} LIKE '%랜섬웨어%' OR ${evidence} LIKE '%취약점%' OR ${evidence} LIKE '%breach%' OR ${evidence} LIKE '%malware%')`;
        clauses.push(`(${strongSubject} OR ${signalMatch} OR ${strongEvidence})`);
        incidentRank = `CASE WHEN ${strongSubject} THEN 0 WHEN ${signalMatch} THEN 1 WHEN ${strongEvidence} THEN 2 ELSE 3 END,`;
      } else {
        const strongSubject = `(${subject} LIKE '%장애%' OR ${subject} LIKE '%오류%' OR ${subject} LIKE '%중단%' OR ${subject} LIKE '%접속불가%' OR ${subject} LIKE '%outage%' OR ${subject} LIKE '%incident%')`;
        const strongEvidence = `(${evidence} LIKE '%장애%' OR ${evidence} LIKE '%오류%' OR ${evidence} LIKE '%중단%' OR ${evidence} LIKE '%접속불가%' OR ${evidence} LIKE '%outage%' OR ${evidence} LIKE '%incident%')`;
        clauses.push(`(${strongSubject} OR ${signalMatch} OR ${strongEvidence})`);
        incidentRank = `CASE WHEN ${strongSubject} THEN 0 WHEN ${signalMatch} THEN 1 WHEN ${strongEvidence} THEN 2 ELSE 3 END,`;
      }
    }
    if (hasDueRange) {
      clauses.push('pc.work_state IN (\'action_required\', \'waiting\', \'decision_required\', \'review_required\')');
    }

    for (const signal of filters.signals || []) {
      clauses.push('EXISTS (SELECT 1 FROM json_each(pc.signals_json) WHERE json_each.value = ?)');
      params.push(signal);
    }
    if (filters.reviewOnly) clauses.push('pc.review_status = \'review_required\'');
    if (filters.dueRange?.requiresDue === true) clauses.push('pc.due_at IS NOT NULL');
    if (filters.dueRange?.requiresDue === false) clauses.push('pc.due_at IS NULL');
    if (filters.dueRange?.from) {
      clauses.push('pc.due_at >= ?');
      params.push(filters.dueRange.from);
    }
    if (filters.dueRange?.before) {
      clauses.push('pc.due_at < ?');
      params.push(filters.dueRange.before);
    }
    if (filters.project) {
      const pattern = `%${normalizeProjectName(filters.project)}%`;
      clauses.push(`(
        p.normalized_name LIKE ?
        OR EXISTS (
          SELECT 1 FROM json_each(p.aliases_json)
          WHERE LOWER(CAST(json_each.value AS TEXT)) LIKE ?
        )
        OR LOWER(pc.project_candidate_json) LIKE ?
      )`);
      params.push(pattern, pattern, pattern);
    }

    if (coverageMode) {
      const minimumCoverage = Number(searchPlan.fallbackPolicy?.minimumCoverage || 0);
      clauses.push(`${matchedSoftCountSelect} >= ?`);
      params.push(minimumCoverage);
    }

    const subjectTerms = residualTokens.slice(0, 6).map((token) => `LOWER(m.subject) LIKE ${sqlLiteral(`%${token.toLowerCase()}%`)}`);
    const subjectRank = subjectTerms.length
      ? `CASE WHEN ${subjectTerms.join(' AND ')} THEN 0 WHEN ${subjectTerms.join(' OR ')} THEN 1 ELSE 2 END,`
      : '';
    const textRank = residualTokens.length ? 'rank ASC,' : '';
    const stateRank = residualTokens.length
      ? `CASE pc.work_state
          WHEN 'action_required' THEN 1
          WHEN 'waiting' THEN 2
          WHEN 'decision_required' THEN 3
          WHEN 'completed' THEN 4
          WHEN 'reference' THEN 5
          ELSE 6
        END,`
      : `CASE pc.work_state
          WHEN 'review_required' THEN 1
          WHEN 'decision_required' THEN 2
          WHEN 'action_required' THEN 3
          WHEN 'waiting' THEN 4
          ELSE 5
        END,`;

    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name,
             ${rankSelect}, ${matchedSoftCountSelect} AS matched_soft_count
      FROM messages m
      JOIN precision_classifications pc ON pc.message_id = m.id
      LEFT JOIN projects p ON p.id = pc.primary_project_id
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      ${joins.join('\n')}
      WHERE ${clauses.join(' AND ')}
      ORDER BY
        CASE WHEN m.is_promotional = 1 AND pc.review_status <> 'corrected' THEN 1 ELSE 0 END ASC,
        ${parsedQuery?.sortOrder === 'date_desc' ? 'COALESCE(m.received_at, m.sent_at, m.first_seen_at) DESC, m.id DESC,' : ''}
        ${semanticRank}
        ${incidentRank}
        ${subjectRank}
        ${textRank}
        ${stateRank}
        CASE pc.priority WHEN 'critical' THEN 1 WHEN 'high' THEN 2 WHEN 'normal' THEN 3 ELSE 4 END,
        CASE WHEN pc.due_at IS NULL THEN 1 ELSE 0 END,
        pc.due_at ASC,
        COALESCE(m.received_at, m.sent_at, m.first_seen_at) DESC
      LIMIT ?
    `).all(...params, boundedLimit(limit, 25, 100));

    return rows.map((row) => ({
      message: rowToMessage(row),
      classification: this.getPrecisionClassification(mailboxId, row.graph_id),
      rank: Number(row.rank || 0),
      matchedSoftCount: Number(row.matched_soft_count || 0),
      matchedAnchorKinds: hardAnchorKinds,
    }));
  }

  saveFeedback(mailboxId, graphId, feedback) {
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) throw new Error(`Cannot save feedback for unknown message: ${graphId}.`);
    if (!FEEDBACK_VALUES.has(feedback.userStatus)) throw new Error('Invalid feedback status.');
    const now = feedback.savedAt || this.now();
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO message_feedback(
          message_id, user_status, reason_code, reason_label, note,
          sender_snapshot, subject_snapshot, subject_tokens_json,
          saved_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          user_status = excluded.user_status,
          reason_code = excluded.reason_code,
          reason_label = excluded.reason_label,
          note = excluded.note,
          sender_snapshot = excluded.sender_snapshot,
          subject_snapshot = excluded.subject_snapshot,
          subject_tokens_json = excluded.subject_tokens_json,
          saved_at = excluded.saved_at,
          updated_at = excluded.updated_at
      `).run(
        message.id,
        feedback.userStatus,
        feedback.reasonCode || '',
        feedback.reasonLabel || '',
        feedback.note || '',
        feedback.sender || message.sender_email || '',
        feedback.subject || message.subject || '',
        jsonText(feedback.subjectTokens, []),
        now,
        this.now(),
      );
      this.db.prepare(`
        INSERT INTO feedback_events(
          message_id, user_status, reason_code, reason_label, note, saved_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        message.id,
        feedback.userStatus,
        feedback.reasonCode || '',
        feedback.reasonLabel || '',
        feedback.note || '',
        now,
      );
    });
    return this.getFeedback(mailboxId, graphId);
  }

  getFeedback(mailboxId, graphId) {
    const row = this.db.prepare(`
      SELECT f.*, m.graph_id, m.sender_email, m.subject
      FROM message_feedback f
      JOIN messages m ON m.id = f.message_id
      WHERE m.mailbox_id = ? AND m.graph_id = ?
    `).get(mailboxId, graphId);
    if (!row) return null;
    return {
      messageId: row.graph_id,
      userStatus: row.user_status,
      reasonCode: row.reason_code,
      reasonLabel: row.reason_label,
      note: row.note,
      sender: row.sender_snapshot || row.sender_email,
      subject: row.subject_snapshot || row.subject,
      subjectTokens: parseJson(row.subject_tokens_json, []),
      savedAt: row.saved_at,
    };
  }

  getFeedbackMap(mailboxId) {
    const rows = this.db.prepare(`
      SELECT f.*, m.graph_id, m.sender_email, m.subject
      FROM message_feedback f
      JOIN messages m ON m.id = f.message_id
      WHERE m.mailbox_id = ?
      ORDER BY f.saved_at DESC
    `).all(mailboxId);
    return Object.fromEntries(rows.map((row) => [row.graph_id, {
      messageId: row.graph_id,
      userStatus: row.user_status,
      reasonCode: row.reason_code,
      reasonLabel: row.reason_label,
      note: row.note,
      sender: row.sender_snapshot || row.sender_email,
      subject: row.subject_snapshot || row.subject,
      subjectTokens: parseJson(row.subject_tokens_json, []),
      savedAt: row.saved_at,
    }]));
  }

  getAnalysis(mailboxId, graphId, cacheKey) {
    const row = this.db.prepare(`
      SELECT a.* FROM message_analysis a
      JOIN messages m ON m.id = a.message_id
      WHERE m.mailbox_id = ? AND m.graph_id = ? AND a.cache_key = ?
    `).get(mailboxId, graphId, cacheKey);
    return row ? this.analysisRow(row) : null;
  }

  saveAnalysis(mailboxId, graphId, cacheKey, analysis) {
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) throw new Error(`Cannot save analysis for unknown message: ${graphId}.`);
    const status = STATUS_VALUES.has(analysis.status) ? analysis.status : 'active';
    const now = analysis.analyzedAt || this.now();
    this.db.prepare(`
      INSERT INTO message_analysis(
        message_id, cache_key, source, provider, model, prompt_version,
        status, confidence, summary_json, evidence_json, actions_json,
        rationale, error_code, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(message_id, cache_key) DO UPDATE SET
        source = excluded.source,
        provider = excluded.provider,
        model = excluded.model,
        prompt_version = excluded.prompt_version,
        status = excluded.status,
        confidence = excluded.confidence,
        summary_json = excluded.summary_json,
        evidence_json = excluded.evidence_json,
        actions_json = excluded.actions_json,
        rationale = excluded.rationale,
        error_code = excluded.error_code,
        error_message = excluded.error_message,
        -- Time lost to an outage does not count against the week in which an unclear failure is retried.
        created_at = CASE WHEN message_analysis.error_code IN (SELECT value FROM json_each('${PROVIDER_OUTAGES}'))
          THEN excluded.created_at ELSE message_analysis.created_at END,
        updated_at = excluded.updated_at
    `).run(
      message.id,
      cacheKey,
      analysis.source || 'ai',
      analysis.provider || 'rules',
      analysis.model || '',
      analysis.promptVersion || '',
      status,
      Number.isFinite(Number(analysis.confidence)) ? Number(analysis.confidence) : null,
      jsonText(analysis.summary, []),
      jsonText(analysis.evidenceItems, []),
      jsonText(analysis.nextActions, []),
      analysis.aiRationale || '',
      analysis.errorCode || '',
      analysis.errorMessage || '',
      now,
      now,
    );
    return this.getAnalysis(mailboxId, graphId, cacheKey);
  }

  analysisRow(row) {
    return {
      status: row.status,
      summary: parseJson(row.summary_json, []),
      evidenceItems: parseJson(row.evidence_json, []),
      nextActions: parseJson(row.actions_json, []),
      aiRationale: row.rationale || '',
      aiProvider: row.provider || 'rules',
      aiModel: row.model || '',
      promptVersion: row.prompt_version || '',
      source: row.source,
      confidence: row.confidence,
      updatedAt: row.updated_at,
    };
  }

  searchMessages(mailboxId, query, { limit = 25 } = {}) {
    const tokens = String(query || '')
      .normalize('NFKC')
      .match(/[\p{L}\p{N}_-]+/gu) || [];
    if (!tokens.length) return [];
    const ftsQuery = tokens.slice(0, 12).map((token) => `"${token.replace(/"/g, '""')}"`).join(' AND ');
    const rows = this.db.prepare(`
      SELECT m.*, f.display_name AS folder_display_name, f.well_known_name AS folder_well_known_name,
             bm25(message_fts) AS rank
      FROM message_fts
      JOIN messages m ON m.id = message_fts.rowid
      LEFT JOIN mail_folders f ON f.id = m.folder_id
      WHERE message_fts MATCH ? AND m.mailbox_id = ? AND m.deleted_at IS NULL
      ORDER BY rank, COALESCE(m.received_at, m.sent_at, m.first_seen_at) DESC
      LIMIT ?
    `).all(ftsQuery, mailboxId, boundedLimit(limit));
    return rows.map((row) => ({ ...rowToMessage(row), rank: Number(row.rank) }));
  }

  getSyncStatus(mailboxId) {
    const folders = this.db.prepare(`
      SELECT id, graph_id, well_known_name, display_name, sync_state,
             CASE WHEN delta_link <> '' THEN 1 ELSE 0 END AS has_delta_cursor,
             CASE WHEN next_link <> '' THEN 1 ELSE 0 END AS has_resume_cursor,
             last_sync_started_at, last_sync_completed_at,
             last_error_code, last_error_message
      FROM mail_folders WHERE mailbox_id = ? ORDER BY id
    `).all(mailboxId);
    const latestRuns = this.db.prepare(`
      SELECT r.* FROM sync_runs r
      WHERE r.mailbox_id = ? ORDER BY r.started_at DESC, r.id DESC LIMIT 20
    `).all(mailboxId);
    return { folders, latestRuns };
  }

  recordLegacyImport(record) {
    return this.db.prepare(`
      INSERT INTO legacy_imports(
        source_name, source_digest, mailbox_count, message_count,
        feedback_count, analysis_count, imported_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_digest) DO NOTHING
    `).run(
      record.sourceName,
      record.sourceDigest,
      record.mailboxCount || 0,
      record.messageCount || 0,
      record.feedbackCount || 0,
      record.analysisCount || 0,
      record.importedAt || this.now(),
    );
  }

  hasLegacyImport(sourceDigest) {
    return Boolean(this.db.prepare('SELECT 1 FROM legacy_imports WHERE source_digest = ?').get(sourceDigest));
  }

  audit(eventType, { entityType = '', entityId = '', payload = {} } = {}) {
    const createdAt = this.now();
    const result = this.db.prepare(`
      INSERT INTO audit_events(event_type, entity_type, entity_id, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(eventType, entityType, String(entityId), jsonText(payload, {}), createdAt);
    return {
      id: number(result.lastInsertRowid),
      eventType,
      entityType,
      entityId: String(entityId),
      payload,
      createdAt,
    };
  }

  latestAuditEvent(eventType, { entityType = '', entityId = '' } = {}) {
    const row = this.db.prepare(`
      SELECT id, event_type, entity_type, entity_id, payload_json, created_at
      FROM audit_events
      WHERE event_type = ? AND entity_type = ? AND entity_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `).get(eventType, entityType, String(entityId));
    if (!row) return null;
    return {
      id: number(row.id),
      eventType: row.event_type,
      entityType: row.entity_type,
      entityId: row.entity_id,
      payload: parseJson(row.payload_json, {}),
      createdAt: row.created_at,
    };
  }

  recordBackupManifest({
    backupName,
    checksumSha256,
    sizeBytes,
    schemaVersion,
    recordCounts = {},
    integrity = {},
    createdAt = this.now(),
    verifiedAt = this.now(),
  }) {
    if (!backupName || !checksumSha256) throw new Error('backupName and checksumSha256 are required.');
    this.db.prepare(`
      INSERT INTO backup_manifests(
        backup_name, checksum_sha256, size_bytes, schema_version,
        record_counts_json, integrity_json, created_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(backup_name) DO UPDATE SET
        checksum_sha256 = excluded.checksum_sha256,
        size_bytes = excluded.size_bytes,
        schema_version = excluded.schema_version,
        record_counts_json = excluded.record_counts_json,
        integrity_json = excluded.integrity_json,
        created_at = excluded.created_at,
        verified_at = excluded.verified_at
    `).run(
      String(backupName),
      String(checksumSha256),
      Math.max(Number(sizeBytes || 0), 0),
      Math.max(Number(schemaVersion || 0), 0),
      jsonText(recordCounts, {}),
      jsonText(integrity, {}),
      String(createdAt),
      String(verifiedAt),
    );
    return this.db.prepare('SELECT * FROM backup_manifests WHERE backup_name = ?').get(String(backupName));
  }

  listBackupManifests({ limit = 20 } = {}) {
    return this.db.prepare(`
      SELECT backup_name, checksum_sha256, size_bytes, schema_version,
             record_counts_json, integrity_json, created_at, verified_at
      FROM backup_manifests
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(boundedLimit(limit, 20, 100)).map((row) => ({
      backupName: row.backup_name,
      checksumSha256: row.checksum_sha256,
      sizeBytes: number(row.size_bytes),
      schemaVersion: number(row.schema_version),
      recordCounts: parseJson(row.record_counts_json, {}),
      integrity: parseJson(row.integrity_json, {}),
      createdAt: row.created_at,
      verifiedAt: row.verified_at,
    }));
  }

  createOperatorJob({
    jobKey,
    jobType,
    input = {},
    maxAttempts = 3,
    queuedAt = this.now(),
  }) {
    if (!jobKey || !jobType) throw new Error('jobKey and jobType are required.');
    this.db.prepare(`
      INSERT INTO operator_jobs(
        job_key, job_type, status, attempt_count, max_attempts,
        input_json, result_json, queued_at, updated_at
      ) VALUES (?, ?, 'queued', 0, ?, ?, '{}', ?, ?)
    `).run(
      String(jobKey),
      String(jobType),
      Math.min(Math.max(Number(maxAttempts || 3), 1), 10),
      jsonText(input, {}),
      String(queuedAt),
      String(queuedAt),
    );
    return this.getOperatorJob(jobKey);
  }

  getOperatorJob(jobKey) {
    const row = this.db.prepare('SELECT * FROM operator_jobs WHERE job_key = ?').get(String(jobKey));
    return row ? this.operatorJobRow(row) : null;
  }

  markOperatorJobRunning(jobKey, attempt, startedAt = this.now()) {
    this.db.prepare(`
      UPDATE operator_jobs
      SET status = 'running', attempt_count = ?, started_at = COALESCE(started_at, ?),
          error_code = '', error_message = '', updated_at = ?
      WHERE job_key = ?
    `).run(Math.max(Number(attempt || 1), 1), String(startedAt), String(startedAt), String(jobKey));
    return this.getOperatorJob(jobKey);
  }

  completeOperatorJob(jobKey, result = {}, completedAt = this.now()) {
    this.db.prepare(`
      UPDATE operator_jobs
      SET status = 'completed', result_json = ?, completed_at = ?, updated_at = ?
      WHERE job_key = ?
    `).run(jsonText(result, {}), String(completedAt), String(completedAt), String(jobKey));
    return this.getOperatorJob(jobKey);
  }

  failOperatorJob(jobKey, error, {
    deadLetter = false,
    result = {},
    completedAt = this.now(),
  } = {}) {
    const code = String(error?.code || 'OPERATOR_JOB_FAILED').slice(0, 160);
    const message = String(error instanceof Error ? error.message : error || 'Operator job failed.').slice(0, 1000);
    const status = deadLetter ? 'dead-letter' : 'failed';
    this.db.prepare(`
      UPDATE operator_jobs
      SET status = ?, result_json = ?, error_code = ?, error_message = ?,
          completed_at = ?, updated_at = ?
      WHERE job_key = ?
    `).run(status, jsonText(result, {}), code, message, String(completedAt), String(completedAt), String(jobKey));
    return this.getOperatorJob(jobKey);
  }

  listOperatorJobs({ limit = 50, status = '' } = {}) {
    const bounded = boundedLimit(limit, 50, 200);
    const rows = status
      ? this.db.prepare(`
          SELECT * FROM operator_jobs WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT ?
        `).all(String(status), bounded)
      : this.db.prepare(`
          SELECT * FROM operator_jobs ORDER BY updated_at DESC, id DESC LIMIT ?
        `).all(bounded);
    return rows.map((row) => this.operatorJobRow(row));
  }

  operatorJobRow(row) {
    return {
      id: number(row.id),
      jobKey: row.job_key,
      jobType: row.job_type,
      status: row.status,
      attemptCount: number(row.attempt_count),
      maxAttempts: number(row.max_attempts),
      input: parseJson(row.input_json, {}),
      result: parseJson(row.result_json, {}),
      errorCode: row.error_code || '',
      errorMessage: row.error_message || '',
      queuedAt: row.queued_at,
      startedAt: row.started_at || null,
      completedAt: row.completed_at || null,
      updatedAt: row.updated_at,
    };
  }

  recordDeadLetter({
    jobId = null,
    eventType,
    entityType = '',
    entityId = '',
    errorCode = '',
    errorMessage = '',
    payload = {},
    createdAt = this.now(),
  }) {
    if (!eventType) throw new Error('eventType is required.');
    const result = this.db.prepare(`
      INSERT INTO dead_letter_events(
        job_id, event_type, entity_type, entity_id, error_code,
        error_message, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      jobId == null ? null : Number(jobId),
      String(eventType),
      String(entityType),
      String(entityId),
      String(errorCode).slice(0, 160),
      String(errorMessage).slice(0, 1000),
      jsonText(payload, {}),
      String(createdAt),
    );
    return this.db.prepare('SELECT * FROM dead_letter_events WHERE id = ?').get(Number(result.lastInsertRowid));
  }

  listDeadLetters({ limit = 50, includeResolved = false } = {}) {
    const bounded = boundedLimit(limit, 50, 200);
    const rows = includeResolved
      ? this.db.prepare('SELECT * FROM dead_letter_events ORDER BY created_at DESC, id DESC LIMIT ?').all(bounded)
      : this.db.prepare(`
          SELECT * FROM dead_letter_events
          WHERE resolved_at IS NULL
          ORDER BY created_at DESC, id DESC
          LIMIT ?
        `).all(bounded);
    return rows.map((row) => ({
      id: number(row.id),
      jobId: row.job_id == null ? null : number(row.job_id),
      eventType: row.event_type,
      entityType: row.entity_type,
      entityId: row.entity_id,
      errorCode: row.error_code,
      errorMessage: row.error_message,
      payload: parseJson(row.payload_json, {}),
      createdAt: row.created_at,
      resolvedAt: row.resolved_at || null,
    }));
  }

  saveWorkLink(mailboxId, link) {
    if (link.status && link.status !== 'candidate') {
      throw Object.assign(new Error('Phase 1 persists candidate WorkLinks only.'), { code: 'WORK_LINK_AUTO_CONFIRM_FORBIDDEN' });
    }
    const now = this.now();
    const row = this.db.prepare(`
      INSERT INTO work_links(
        mailbox_id, message_id, graph_id, object_type, system, external_id,
        name, confidence, evidence_json, status, corrected_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', NULL, ?, ?)
      ON CONFLICT(mailbox_id, message_id, system, object_type, external_id) DO UPDATE SET
        name = excluded.name,
        confidence = excluded.confidence,
        evidence_json = excluded.evidence_json,
        status = 'candidate',
        corrected_by = NULL,
        updated_at = excluded.updated_at
      RETURNING *
    `).get(
      mailboxId,
      Number(link.messageDatabaseId),
      String(link.graphId || ''),
      link.objectType,
      link.system || 'notion',
      String(link.externalId || ''),
      String(link.name || ''),
      Number(link.confidence),
      jsonText(link.evidence || [], []),
      now,
      now,
    );
    return this.workLinkRow(row);
  }

  supersedeWorkLinks(mailboxId) {
    this.db.prepare(`
      UPDATE work_links
      SET status = 'superseded', updated_at = ?
      WHERE mailbox_id = ? AND status = 'candidate'
    `).run(this.now(), mailboxId);
  }

  listWorkLinks(mailboxId, { includeSuperseded = false } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM work_links
      WHERE mailbox_id = ? AND (? = 1 OR status = 'candidate')
      ORDER BY updated_at DESC, id DESC
    `).all(mailboxId, includeSuperseded ? 1 : 0);
    return rows.map((row) => this.workLinkRow(row));
  }

  workLinkRow(row) {
    if (!row) return null;
    return {
      id: number(row.id),
      mailboxId: number(row.mailbox_id),
      messageId: number(row.message_id),
      graphId: row.graph_id,
      objectType: row.object_type,
      system: row.system,
      externalId: row.external_id,
      name: row.name,
      confidence: Number(row.confidence),
      evidence: parseJson(row.evidence_json, []),
      status: row.status,
      correctedBy: row.corrected_by || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  workLinkStats(mailboxId) {
    const active = this.countMessages(mailboxId);
    const linkedRow = this.db.prepare(`
      SELECT COUNT(DISTINCT message_id) AS count
      FROM work_links
      WHERE mailbox_id = ? AND status = 'candidate'
    `).get(mailboxId);
    const linkedCandidate = number(linkedRow?.count);
    const byTypeRows = this.db.prepare(`
      SELECT object_type, COUNT(*) AS count
      FROM work_links
      WHERE mailbox_id = ? AND status = 'candidate'
      GROUP BY object_type
    `).all(mailboxId);
    const byObjectType = Object.fromEntries(byTypeRows.map((row) => [row.object_type, number(row.count)]));
    return {
      active,
      linkedCandidate,
      unassigned: Math.max(active - linkedCandidate, 0),
      byObjectType,
    };
  }

  isProtectedWorkLinkProjection(classification) {
    return isProtectedWorkLinkProjection(classification);
  }

  isWorkLinkDerivedClassification(classification) {
    return isWorkLinkDerivedClassification(classification);
  }

  getWorkLinkRefreshState(mailboxId) {
    const stored = this.getMetadata(`work_link_refresh:${mailboxId}`, null);
    if (!stored || typeof stored !== 'object') {
      return {
        status: 'none',
        completeness: 'none',
        stale: false,
        messagesSeen: 0,
        messagesTotal: 0,
        pages: 0,
        revision: null,
        watermarks: {
          source: { at: null, count: 0 },
          analysisComplete: { at: null, count: 0 },
        },
      };
    }
    return stored;
  }

  recordWorkLinkRefreshState(mailboxId, state) {
    const previous = this.getWorkLinkRefreshState(mailboxId);
    const next = {
      ...previous,
      ...state,
      watermarks: {
        source: {
          at: state.watermarks?.source?.at ?? state.refreshedAt ?? this.now(),
          count: state.watermarks?.source?.count ?? state.messagesSeen ?? 0,
        },
        analysisComplete: state.completeness === 'complete'
          ? {
            at: state.refreshedAt ?? this.now(),
            count: state.watermarks?.analysisComplete?.count ?? state.created ?? 0,
          }
          : (previous.watermarks?.analysisComplete || { at: null, count: 0 }),
      },
    };
    this.setMetadata(`work_link_refresh:${mailboxId}`, next);
    return next;
  }

  applyWorkLinkCandidateResolution(mailboxId, graphId, link, { revision = null } = {}) {
    const current = this.getPrecisionClassification(mailboxId, graphId);
    if (isProtectedWorkLinkProjection(current)) return current;
    const message = this.getMessageRecord(mailboxId, graphId);
    if (!message) return current;
    if (!link && !current) return null;

    const candidate = workLinkCandidateProjection(link, revision);
    if (!current) {
      return this.savePrecisionClassification(mailboxId, graphId, {
        workState: 'reference',
        nextActor: 'unknown',
        priority: 'normal',
        projectResolution: 'candidate',
        projectCandidate: candidate,
        signals: [],
        evidence: {},
        confidence: { project: link.confidence },
        reviewReasons: [],
        source: 'rules',
        provider: WORKLINK_PROJECTION_PROVIDER,
        model: '',
        promptVersion: WORKLINK_PROJECTION_VERSION,
        reviewStatus: 'auto',
      });
    }

    return this.savePrecisionClassification(mailboxId, graphId, classificationWritePayload(current, {
      projectResolution: link ? 'candidate' : 'unassigned',
      projectCandidate: link ? candidate : workLinkCandidateProjection(null, revision),
      provider: WORKLINK_PROJECTION_PROVIDER,
      promptVersion: WORKLINK_PROJECTION_VERSION,
      confidence: {
        ...(current.confidence && typeof current.confidence === 'object' ? current.confidence : {}),
        project: link ? link.confidence : 0,
      },
    }));
  }

  commitWorkLinkRefresh(mailboxId, collected, { revision, sourceSnapshot, messagesTotal = collected.length, pages = 1 } = {}) {
    return this.transaction(() => {
      if (!sourceSnapshot?.hash || !Number.isInteger(sourceSnapshot.count)) {
        throw Object.assign(new Error('WorkLink refresh requires a source snapshot.'), { code: 'WORKLINK_SOURCE_SNAPSHOT_REQUIRED' });
      }
      // Check inside BEGIN IMMEDIATE so a concurrent writer cannot race the swap.
      const currentSource = this.getWorkLinkSourceSnapshot(mailboxId);
      const collectedSource = workLinkSourceSnapshot(collected, (item) => item.message);
      if ([currentSource, collectedSource].some((source) => (
        source.hash !== sourceSnapshot.hash || source.count !== sourceSnapshot.count
      ))) {
        throw Object.assign(new Error('Mailbox source changed during WorkLink collection; retry refresh.'), { code: 'WORKLINK_SOURCE_CHANGED' });
      }
      this.supersedeWorkLinks(mailboxId);
      const created = [];
      const linkedGraphIds = new Set();
      for (const { message, matches } of collected) {
        if (!matches.length) {
          this.applyWorkLinkCandidateResolution(mailboxId, message.id, null, { revision });
          continue;
        }
        for (const match of matches) {
          const saved = this.saveWorkLink(mailboxId, {
            ...match,
            messageDatabaseId: message.databaseId,
            status: 'candidate',
          });
          created.push(saved);
          linkedGraphIds.add(message.id);
          this.applyWorkLinkCandidateResolution(mailboxId, message.id, saved, { revision });
        }
      }
      const classifications = this.getPrecisionClassificationMap(mailboxId);
      for (const [graphId, classification] of Object.entries(classifications)) {
        if (linkedGraphIds.has(graphId)) continue;
        if (isProtectedWorkLinkProjection(classification)) continue;
        if (!isWorkLinkDerivedClassification(classification) && classification.projectResolution !== 'unassigned') {
          continue;
        }
        this.applyWorkLinkCandidateResolution(mailboxId, graphId, null, { revision });
      }
      const refreshedAt = this.now();
      const refresh = this.recordWorkLinkRefreshState(mailboxId, {
        status: 'complete',
        completeness: 'complete',
        stale: false,
        revision,
        messagesSeen: collected.length,
        messagesTotal,
        pages,
        created: created.length,
        refreshedAt,
        error: null,
        watermarks: {
          source: { at: refreshedAt, count: collected.length },
          analysisComplete: { at: refreshedAt, count: created.length },
        },
      });
      return { created, revision, refresh };
    });
  }

  counts() {
    const tables = [
      'mailboxes',
      'mail_folders',
      'persons',
      'threads',
      'messages',
      'attachments',
      'message_feedback',
      'message_analysis',
      'observations',
      'operator_jobs',
      'dead_letter_events',
      'outbox_items',
      'backup_manifests',
      'projects',
      'precision_classifications',
      'precision_classification_events',
      'precision_corrections',
      'precision_correction_events',
      'work_links',
    ];
    return Object.fromEntries(tables.map((table) => [
      table,
      number(this.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count),
    ]));
  }

  integrityCheck() {
    const quick = this.db.prepare('PRAGMA quick_check').all().map((row) => Object.values(row)[0]);
    const foreignKeys = this.db.prepare('PRAGMA foreign_key_check').all();
    const ok = quick.length === 1 && quick[0] === 'ok' && foreignKeys.length === 0;
    return { ok, quickCheck: quick, foreignKeyErrors: foreignKeys };
  }

  storageStatus() {
    const migration = this.db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
    const integrity = this.integrityCheck();
    const sizeBytes = existsSync(this.databasePath) ? statSync(this.databasePath).size : 0;
    return {
      ready: integrity.ok,
      // Keep the public storage contract at v9 while forward-only operational
      // tables (such as reconciliation queues) can advance independently.
      schemaVersion: Math.min(number(migration.version), 9),
      sizeBytes,
      counts: this.counts(),
      integrity,
      wal: this.walStatus(),
    };
  }

  walStatus() {
    const autoCheckpoint = this.db.prepare('PRAGMA wal_autocheckpoint').get();
    const autoCheckpointPages = number(Object.values(autoCheckpoint || {})[0]);
    const walPath = `${this.databasePath}-wal`;
    return {
      autoCheckpointPages,
      sizeBytes: existsSync(walPath) ? statSync(walPath).size : 0,
    };
  }

  checkpointWal(mode = 'PASSIVE') {
    const normalized = String(mode || '').trim().toUpperCase();
    if (!['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(normalized)) {
      throw new Error('Unsupported WAL checkpoint mode.');
    }
    const row = this.db.prepare(`PRAGMA wal_checkpoint(${normalized})`).get() || {};
    this.protectDatabaseFiles();
    return {
      mode: normalized,
      busy: number(row.busy ?? Object.values(row)[0]),
      logFrames: number(row.log ?? Object.values(row)[1]),
      checkpointedFrames: number(row.checkpointed ?? Object.values(row)[2]),
      ...this.walStatus(),
    };
  }

  backupTo(targetPath) {
    const target = resolve(targetPath);
    if (!isAbsolute(targetPath)) throw new Error('Backup target must be absolute.');
    if (target === this.databasePath) throw new Error('Backup target must differ from the live database.');
    if (existsSync(target)) throw new Error('Backup target already exists.');
    const backupDirectory = dirname(target);
    ensurePrivateDirectorySync(backupDirectory);
    this.db.exec('PRAGMA wal_checkpoint(FULL);');
    this.db.exec(`VACUUM INTO ${sqlLiteral(target)};`);
    chmodSync(target, 0o600);
    const backup = new DatabaseSync(target, { readOnly: true });
    try {
      backup.exec('PRAGMA foreign_keys = ON;');
      const quick = backup.prepare('PRAGMA quick_check').all().map((row) => Object.values(row)[0]);
      const foreignKeys = backup.prepare('PRAGMA foreign_key_check').all();
      if (!(quick.length === 1 && quick[0] === 'ok' && foreignKeys.length === 0)) {
        throw new Error('Backup integrity verification failed.');
      }
    } finally {
      backup.close();
    }
    return { path: target, sizeBytes: statSync(target).size, createdAt: this.now() };
  }

  markHandledElsewhere(mailboxId, messageId, { channel, note = '', actor, now = this.now() } = {}) {
    return markHandledElsewhereRecord({
      db: this.db,
      mailboxId,
      messageId,
      channel,
      note,
      actor,
      now,
    });
  }

  undoHandledElsewhere(mailboxId, messageId, { actor, now = this.now() } = {}) {
    return undoHandledElsewhereRecord({
      db: this.db,
      mailboxId,
      messageId,
      actor,
      now,
    });
  }

  getHandledElsewhere(mailboxId, messageId) {
    return getHandledElsewhereRecord(this.db, mailboxId, messageId);
  }

  close() {
    if (this.closed) return;
    if (this.initialize) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    this.db.close();
    this.closed = true;
  }
}

export const sqliteStoreInternals = {
  digest,
  normalizeEmail,
  normalizeProjectKey,
  normalizeProjectName,
  normalizeSubject,
  parseJson,
  precisionRow,
  projectRow,
  rowToMessage,
};
