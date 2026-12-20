import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import * as fs from 'node:fs'
import { mkdirSync, copyFileSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { sha256, newId, nowIso, TextError } from './text.ts'

export const FORMAT_VERSION = 4

export class StorageError extends Error {
  code: string
  constructor(code: string, message: string) { super(message); this.code = code }
}

export interface StoreFaults { failNextCommit?: boolean; failIndexSync?: boolean; failMigrationOnce?: boolean }

const SCHEMA_BASE = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS works (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  head_revision_id TEXT, main_branch_id TEXT NOT NULL DEFAULT 'main',
  import_format TEXT NOT NULL DEFAULT 'txt', import_encoding TEXT NOT NULL DEFAULT 'utf-8',
  import_bom INTEGER NOT NULL DEFAULT 0, import_newline TEXT NOT NULL DEFAULT '\\n',
  import_object_sha TEXT, import_original_size INTEGER NOT NULL DEFAULT 0,
  last_chapter_id TEXT, last_paragraph_id TEXT, last_cursor_offset INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL DEFAULT '{}', deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS chapters (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, title TEXT NOT NULL, volume TEXT NOT NULL DEFAULT '',
  order_index REAL NOT NULL, preamble INTEGER NOT NULL DEFAULT 0, heading_raw TEXT,
  locked INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, source_anchor TEXT
);
CREATE INDEX IF NOT EXISTS idx_chapters_work ON chapters(work_id, deleted_at, order_index);
CREATE TABLE IF NOT EXISTS paragraphs (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, chapter_id TEXT NOT NULL,
  order_index REAL NOT NULL, text TEXT NOT NULL DEFAULT '', locked INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1, origin TEXT NOT NULL DEFAULT 'author', source_anchor TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_paragraphs_chapter ON paragraphs(chapter_id, deleted_at, order_index);
CREATE INDEX IF NOT EXISTS idx_paragraphs_work ON paragraphs(work_id, deleted_at);
CREATE TABLE IF NOT EXISTS operations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, work_id TEXT, branch_id TEXT NOT NULL DEFAULT 'main',
  type TEXT NOT NULL, actor TEXT NOT NULL, source TEXT, summary TEXT NOT NULL DEFAULT '',
  target_message_id TEXT, created_at TEXT NOT NULL, undo_of TEXT, redo_of TEXT,
  changes_json TEXT NOT NULL, result_json TEXT, status TEXT NOT NULL DEFAULT 'applied',
  revision_id TEXT, request_fingerprint TEXT, group_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_operations_work ON operations(work_id, seq);
CREATE TABLE IF NOT EXISTS revisions (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, branch_id TEXT NOT NULL DEFAULT 'main', number INTEGER NOT NULL,
  parent_id TEXT, op_id TEXT NOT NULL, op_seq INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT, summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revisions_work ON revisions(work_id, number);
CREATE TABLE IF NOT EXISTS pending_sync (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL, base_version INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  op_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_work ON pending_sync(work_id, status, kind);
CREATE VIRTUAL TABLE IF NOT EXISTS paragraph_fts USING fts5(paragraph_id UNINDEXED, work_id UNINDEXED, version UNINDEXED, text, tokenize='trigram');
CREATE TABLE IF NOT EXISTS paragraph_fts_map (paragraph_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY, work_id TEXT, title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, work_id TEXT, role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, context_json TEXT, run_id TEXT,
  status TEXT NOT NULL DEFAULT 'done', meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, conversation_id TEXT, work_id TEXT, user_message_id TEXT, assistant_message_id TEXT,
  purpose TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', phase TEXT, error TEXT,
  provider TEXT, model TEXT, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT,
  tokens_json TEXT, meta_json TEXT, parent_run_id TEXT, batch_id TEXT, candidate_id TEXT, role TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_work ON runs(work_id, created_at);
CREATE TABLE IF NOT EXISTS llm_calls (
  id TEXT PRIMARY KEY, run_id TEXT, conversation_id TEXT, work_id TEXT, batch_id TEXT, candidate_id TEXT,
  role TEXT, purpose TEXT, seq INTEGER NOT NULL DEFAULT 1, provider TEXT, model TEXT,
  request_json TEXT NOT NULL, response_text TEXT, tool_calls_json TEXT, usage_json TEXT,
  status TEXT NOT NULL DEFAULT 'running', error TEXT, latency_ms INTEGER, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_llm_calls_run ON llm_calls(run_id, seq);
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, llm_call_id TEXT, conversation_id TEXT, work_id TEXT,
  batch_id TEXT, candidate_id TEXT, seq INTEGER NOT NULL DEFAULT 1, name TEXT NOT NULL,
  args_json TEXT NOT NULL DEFAULT '{}', result_json TEXT, is_error INTEGER NOT NULL DEFAULT 0,
  read_only INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_run ON tool_calls(run_id, seq);
CREATE TABLE IF NOT EXISTS batches (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, conversation_id TEXT, user_message_id TEXT, run_id TEXT,
  kind TEXT NOT NULL DEFAULT 'draft', scope TEXT NOT NULL DEFAULT 'direction', instruction TEXT NOT NULL DEFAULT '',
  versions INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'queued', base_revision_id TEXT,
  target_json TEXT NOT NULL DEFAULT '{}', meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
  started_at TEXT, finished_at TEXT, error TEXT
);
CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, work_id TEXT NOT NULL, idx INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', phase TEXT, plan TEXT, draft TEXT, critique TEXT, final_text TEXT,
  final_json TEXT, keep_reason TEXT, revised INTEGER NOT NULL DEFAULT 0, attempt INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT, error TEXT, error_code TEXT,
  usage_json TEXT, adopted_json TEXT NOT NULL DEFAULT '[]', base_json TEXT NOT NULL DEFAULT '{}',
  target_json TEXT NOT NULL DEFAULT '{}', meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_candidates_batch ON candidates(batch_id, idx);
CREATE TABLE IF NOT EXISTS candidate_attempts (
  id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL, attempt INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'running',
  started_at TEXT NOT NULL, finished_at TEXT, error TEXT, error_code TEXT, usage_json TEXT
);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, batch_id TEXT, candidate_id TEXT, target_kind TEXT NOT NULL DEFAULT 'candidate',
  target_id TEXT NOT NULL, target_version INTEGER NOT NULL DEFAULT 1, target_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor', stance TEXT NOT NULL DEFAULT 'note', quoted TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '', risk TEXT NOT NULL DEFAULT '', alternative TEXT NOT NULL DEFAULT '', suggestion TEXT NOT NULL DEFAULT '',
  author_status TEXT NOT NULL DEFAULT 'open', author_note TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, run_id TEXT
);
CREATE TABLE IF NOT EXISTS entities (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
  data_json TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'author', source_paragraph_id TEXT, chapter_id TEXT, deleted_at TEXT, op_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_entities_work ON entities(work_id, kind, deleted_at);
CREATE TABLE IF NOT EXISTS relations (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, from_id TEXT NOT NULL, to_id TEXT NOT NULL, type TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '', directed INTEGER NOT NULL DEFAULT 1, data_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1, order_index REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT 'author', source_paragraph_id TEXT, deleted_at TEXT, op_id TEXT,
  semantic TEXT NOT NULL DEFAULT 'association'
);
CREATE INDEX IF NOT EXISTS idx_relations_work ON relations(work_id, deleted_at);
CREATE TABLE IF NOT EXISTS graph_positions (
  work_id TEXT NOT NULL, view TEXT NOT NULL, entity_id TEXT NOT NULL, x REAL NOT NULL DEFAULT 0, y REAL NOT NULL DEFAULT 0,
  PRIMARY KEY(work_id, view, entity_id)
);
CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, entity_id TEXT, holder_id TEXT, channel TEXT NOT NULL,
  predicate TEXT NOT NULL DEFAULT '', object_text TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '',
  story_time TEXT, knowledge_time TEXT, narrative_para_id TEXT, narrative_chapter_id TEXT, narrative_pos REAL,
  source_revision_id TEXT, source_quote TEXT, status TEXT NOT NULL DEFAULT 'active', derived INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'author', importance TEXT NOT NULL DEFAULT 'normal', created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, retracted_at TEXT, retract_reason TEXT, op_id TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_claims_work ON claims(work_id, status, channel);
CREATE TABLE IF NOT EXISTS claim_evidence (
  id TEXT PRIMARY KEY, claim_id TEXT NOT NULL, paragraph_id TEXT, chapter_id TEXT, revision_id TEXT,
  quote TEXT NOT NULL DEFAULT '', revision_version INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL, removed_at TEXT, removed_reason TEXT, op_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_evidence_claim ON claim_evidence(claim_id, active);
CREATE INDEX IF NOT EXISTS idx_evidence_para ON claim_evidence(paragraph_id, active);
CREATE TABLE IF NOT EXISTS claim_basis (
  claim_id TEXT NOT NULL, basis_claim_id TEXT NOT NULL, PRIMARY KEY(claim_id, basis_claim_id)
);
CREATE TABLE IF NOT EXISTS ambiguity_prompts (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, key TEXT NOT NULL, message TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, resolved_at TEXT, resolution TEXT,
  UNIQUE(work_id, key)
);
CREATE TABLE IF NOT EXISTS simulations (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL, input_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT, status TEXT NOT NULL DEFAULT 'done', created_at TEXT NOT NULL, finished_at TEXT, run_id TEXT
);
CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY, work_id TEXT, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'note', body TEXT NOT NULL DEFAULT '',
  source_url TEXT, file_path TEXT, mime TEXT, visibility TEXT NOT NULL DEFAULT 'work', origin TEXT NOT NULL DEFAULT 'author',
  created_by TEXT NOT NULL DEFAULT 'author', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0, data_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_materials_work ON materials(work_id, visibility, archived);
CREATE TABLE IF NOT EXISTS material_versions (
  id TEXT PRIMARY KEY, material_id TEXT NOT NULL, version INTEGER NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
  source_url TEXT, file_path TEXT, created_at TEXT NOT NULL, op_id TEXT
);
CREATE TABLE IF NOT EXISTS material_usages (
  id TEXT PRIMARY KEY, material_id TEXT NOT NULL, material_version INTEGER NOT NULL, work_id TEXT NOT NULL,
  location_json TEXT NOT NULL DEFAULT '{}', quote TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, op_id TEXT
);
CREATE TABLE IF NOT EXISTS favorites (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, text TEXT NOT NULL, source_candidate_id TEXT, source_paragraph_id TEXT,
  note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, deleted_at TEXT, op_id TEXT
);
CREATE TABLE IF NOT EXISTS preferences (
  id TEXT PRIMARY KEY, work_id TEXT, scope TEXT NOT NULL DEFAULT 'work', kind TEXT NOT NULL DEFAULT 'ban_expression',
  content TEXT NOT NULL, before_text TEXT NOT NULL DEFAULT '', after_text TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'author_explicit', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, forgotten_at TEXT, op_id TEXT,
  source_message_id TEXT, priority INTEGER NOT NULL DEFAULT 0, chapter_id TEXT, paragraph_id TEXT,
  reason TEXT NOT NULL DEFAULT '', quarantined INTEGER NOT NULL DEFAULT 0, superseded_by TEXT,
  expires_at TEXT, overrides_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_preferences_work ON preferences(work_id, active, scope);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY, work_id TEXT, material_id TEXT, object_sha TEXT NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'application/octet-stream',
  size INTEGER NOT NULL, created_at TEXT NOT NULL, op_id TEXT
);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, conversation_id TEXT, origin_message_id TEXT, run_id TEXT,
  title TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'open', applied_op_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposals_work ON proposals(work_id, conversation_id, status);
CREATE TABLE IF NOT EXISTS proposal_items (
  id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, ordinal INTEGER NOT NULL, kind TEXT NOT NULL, action TEXT NOT NULL DEFAULT 'create',
  temp_ref TEXT, target_id TEXT, payload_json TEXT NOT NULL DEFAULT '{}', source_json TEXT NOT NULL DEFAULT '{}',
  depends_on_json TEXT NOT NULL DEFAULT '[]', unresolved_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'proposed',
  applied_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_proposal_items ON proposal_items(proposal_id, ordinal);
CREATE TABLE IF NOT EXISTS preference_observations (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'style_note', content TEXT NOT NULL DEFAULT '',
  before_text TEXT NOT NULL DEFAULT '', after_text TEXT NOT NULL DEFAULT '', evidence_json TEXT NOT NULL DEFAULT '[]',
  counterexamples_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'pending', decision TEXT,
  suppressed INTEGER NOT NULL DEFAULT 0, confirmed_preference_id TEXT, source TEXT NOT NULL DEFAULT 'version_diff',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, decided_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_observations_work ON preference_observations(work_id, status, suppressed);
`

/** R43.1 增量表：与旧库同事务迁移；只追加，不改写旧记录。 */
const SCHEMA_R431 = `
CREATE TABLE IF NOT EXISTS intent_reviews (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, work_id TEXT, conversation_id TEXT, action_key TEXT NOT NULL,
  action TEXT NOT NULL, decision TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', envelope_json TEXT NOT NULL DEFAULT '{}',
  verdict_json TEXT NOT NULL DEFAULT '{}', llm_call_id TEXT, allowed INTEGER NOT NULL DEFAULT 0,
  allowed_targets_json TEXT NOT NULL DEFAULT '[]', constraints_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intent_reviews_run ON intent_reviews(run_id, created_at);
CREATE TABLE IF NOT EXISTS author_presence (
  conversation_id TEXT PRIMARY KEY, work_id TEXT, paragraph_id TEXT, selection_json TEXT,
  recent_operation_ids_json TEXT NOT NULL DEFAULT '[]', compare_json TEXT NOT NULL DEFAULT '{}',
  note TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, bound_at TEXT, updated_at TEXT NOT NULL, cleared_at TEXT
);
CREATE TABLE IF NOT EXISTS mandates (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, conversation_id TEXT, run_id TEXT, origin_message_id TEXT,
  author_text TEXT NOT NULL DEFAULT '', deliverable TEXT NOT NULL DEFAULT '', reserved_json TEXT NOT NULL DEFAULT '[]',
  allowed_scopes_json TEXT NOT NULL DEFAULT '[]', budget_json TEXT NOT NULL DEFAULT '{}', used_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active', base_revision_id TEXT, last_revision_id TEXT, checkpoint_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_mandates_work ON mandates(work_id, status);
CREATE TABLE IF NOT EXISTS mandate_events (
  id TEXT PRIMARY KEY, mandate_id TEXT NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL DEFAULT 'system',
  detail_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mandate_events ON mandate_events(mandate_id, created_at);
CREATE TABLE IF NOT EXISTS handovers (
  id TEXT PRIMARY KEY, mandate_id TEXT, work_id TEXT NOT NULL, paragraph_id TEXT NOT NULL,
  previous_version INTEGER, new_version INTEGER, author_text TEXT NOT NULL DEFAULT '', protected_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, op_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_handovers_work ON handovers(work_id, created_at);
CREATE TABLE IF NOT EXISTS analysis_records (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL, target_kind TEXT NOT NULL DEFAULT 'chapter',
  target_id TEXT, candidate_id TEXT, chapter_id TEXT, source_revision_id TEXT, source_hash TEXT NOT NULL DEFAULT '',
  base_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'done', result_json TEXT,
  error TEXT, run_id TEXT, provider TEXT, model TEXT, usage_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, finished_at TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analysis_work ON analysis_records(work_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_analysis_source ON analysis_records(kind, target_id, source_hash);
CREATE TABLE IF NOT EXISTS creative_insights (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  claim TEXT NOT NULL DEFAULT '', evidence_json TEXT NOT NULL DEFAULT '[]', alternatives_json TEXT NOT NULL DEFAULT '[]',
  counterevidence_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'open', source_hash TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, decided_at TEXT,
  decided_by_message_id TEXT, run_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_insights_work ON creative_insights(work_id, kind, status);
CREATE TABLE IF NOT EXISTS custom_dimensions (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, name TEXT NOT NULL, meaning TEXT NOT NULL DEFAULT '',
  applies_to_json TEXT NOT NULL DEFAULT '[]', valid_time TEXT NOT NULL DEFAULT '', unknown_policy TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'author', author TEXT NOT NULL DEFAULT 'author', version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active', renamed_from_json TEXT NOT NULL DEFAULT '[]', source_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, op_id TEXT, origin_message_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_dimensions_work ON custom_dimensions(work_id, status);
CREATE TABLE IF NOT EXISTS dimension_positions (
  id TEXT PRIMARY KEY, dimension_id TEXT NOT NULL, work_id TEXT NOT NULL, subject_id TEXT, holder_id TEXT,
  stance TEXT NOT NULL DEFAULT 'supports', value_text TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
  source_refs_json TEXT NOT NULL DEFAULT '[]', version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL, op_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_dim_positions ON dimension_positions(dimension_id, status);
CREATE TABLE IF NOT EXISTS dimension_events (
  id TEXT PRIMARY KEY, dimension_id TEXT NOT NULL, work_id TEXT NOT NULL, kind TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'author', detail_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, op_id TEXT
);
CREATE TABLE IF NOT EXISTS material_shares (
  id TEXT PRIMARY KEY, material_id TEXT NOT NULL, source_work_id TEXT NOT NULL, target_work_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'revocable', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL,
  revoked_at TEXT, expires_at TEXT, created_by_message_id TEXT, UNIQUE(material_id, target_work_id, status)
);
CREATE TABLE IF NOT EXISTS method_assets (
  id TEXT PRIMARY KEY, source_work_id TEXT, title TEXT NOT NULL, purpose TEXT NOT NULL DEFAULT '',
  applicability TEXT NOT NULL DEFAULT '', materials_needed_json TEXT NOT NULL DEFAULT '[]',
  steps_json TEXT NOT NULL DEFAULT '[]', failures_json TEXT NOT NULL DEFAULT '[]', counterexamples_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active', version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  origin_message_id TEXT, meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS method_licenses (
  id TEXT PRIMARY KEY, method_id TEXT NOT NULL, target_work_id TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'copy',
  status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL, revoked_at TEXT, UNIQUE(method_id, target_work_id, status)
);
CREATE TABLE IF NOT EXISTS reread_results (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, entity_id TEXT NOT NULL, run_id TEXT, conclusion TEXT NOT NULL DEFAULT '',
  evidence_json TEXT NOT NULL DEFAULT '[]', old_eval_compared INTEGER NOT NULL DEFAULT 0, message_id TEXT,
  provider TEXT, model TEXT, usage_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
`

/** R44 增量表：保留兼容 v4 的幂等建表，不改旧字段；临时版本、影响分析与取舍归档只在本地。 */
const SCHEMA_R44 = `
CREATE TABLE IF NOT EXISTS r44_trials (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, conversation_id TEXT, name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active', base_revision_id TEXT, hypothesis_json TEXT NOT NULL DEFAULT '{}',
  changes_json TEXT NOT NULL DEFAULT '[]', history_json TEXT NOT NULL DEFAULT '[]', decisions_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, shelved_at TEXT, abandoned_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_r44_trials_work ON r44_trials(work_id, status, updated_at);
CREATE TABLE IF NOT EXISTS r44_decisions (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT, title TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}', reason_text TEXT, reason_known INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'shelved', source_message_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  resolved_at TEXT, resolution_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_r44_decisions_work ON r44_decisions(work_id, status, updated_at);
`

const SCHEMA_R45 = `
CREATE TABLE IF NOT EXISTS r45_editor_drafts (
  work_id TEXT NOT NULL, paragraph_id TEXT NOT NULL, text TEXT NOT NULL, base_version INTEGER, base_text TEXT, draft_token TEXT, updated_at TEXT NOT NULL,
  PRIMARY KEY (work_id, paragraph_id)
);
CREATE TABLE IF NOT EXISTS r45_app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS r46_chat_drafts (scope_key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS r45_compute_tools (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', source TEXT NOT NULL, input_example_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS r45_compute_results (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, tool_id TEXT, title TEXT NOT NULL, source_hash TEXT NOT NULL, input_json TEXT NOT NULL, result_json TEXT, status TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
`

const SCHEMA = SCHEMA_BASE + SCHEMA_R431 + SCHEMA_R44 + SCHEMA_R45

/** 单一本地事务存储：SQLite（node:sqlite）+ 内容寻址对象目录。所有正式写入经过同一数据库和事务。 */
export class StoryStore {
  readonly dataDir: string
  readonly dbPath: string
  readonly objectsDir: string
  readonly db: DatabaseSync
  faults: StoreFaults
  private txDepth = 0
  private closed = false
  private stmtCache = new Map<string, StatementSync>()
  constructor(options: { dataDir: string; faults?: StoreFaults; dbFileName?: string }) {
    this.dataDir = resolve(options.dataDir)
    this.faults = options.faults ?? {}
    mkdirSync(this.dataDir, { recursive: true, mode: 0o700 })
    this.objectsDir = join(this.dataDir, 'objects')
    mkdirSync(this.objectsDir, { recursive: true, mode: 0o700 })
    this.dbPath = join(this.dataDir, options.dbFileName ?? 'storyos.sqlite3')
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;')
    try { this.migrate() } catch (error) { try { this.db.close() } catch { /* 迁移失败已回滚并关闭连接 */ } throw error }
  }
  private migrate(): void {
    const hasMeta = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get()
    const versionRow = hasMeta ? this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value?: string } | undefined : undefined
    const version = versionRow?.value ? Number(versionRow.value) : 0
    if (version > FORMAT_VERSION) throw new StorageError('FORMAT_TOO_NEW', '数据目录由更新版本的 StoryOS 创建，当前版本拒绝打开以免损坏（请升级插件或恢复备份）')
    if (version === 0) {
      // 新库的建表与版本号在同一事务内；中断不会留下半套结构。
      this.transaction(() => {
        this.db.exec(SCHEMA)
        this.db.exec("INSERT OR REPLACE INTO meta(key,value) VALUES('schema_version','" + FORMAT_VERSION + "'),('format_version','" + FORMAT_VERSION + "'),('created_at','" + nowIso() + "')")
      })
    } else if (version < FORMAT_VERSION) {
      // v1 → v2 → v3 在同一个事务内完成：回执关联/请求指纹、可撤销组、关系语义、偏好范围与提案/观察表。
      // SQLite 的 ALTER/CREATE/UPDATE 与版本号写入同事务；任一步中断都回滚，重开可安全重跑。
      this.transaction(() => {
        if (version < 2) {
          const cols = new Set((this.db.prepare('PRAGMA table_info(operations)').all() as { name: string }[]).map(c => c.name))
          if (!cols.has('revision_id')) this.db.exec('ALTER TABLE operations ADD COLUMN revision_id TEXT')
          if (!cols.has('request_fingerprint')) this.db.exec('ALTER TABLE operations ADD COLUMN request_fingerprint TEXT')
          this.db.exec("UPDATE operations SET revision_id=(SELECT r.id FROM revisions r WHERE r.op_id=operations.id ORDER BY r.number LIMIT 1) WHERE revision_id IS NULL")
        }
        if (version < 3) {
          const opCols = new Set((this.db.prepare('PRAGMA table_info(operations)').all() as { name: string }[]).map(c => c.name))
          if (!opCols.has('group_id')) this.db.exec('ALTER TABLE operations ADD COLUMN group_id TEXT')
          const relCols = new Set((this.db.prepare('PRAGMA table_info(relations)').all() as { name: string }[]).map(c => c.name))
          if (!relCols.has('semantic')) this.db.exec("ALTER TABLE relations ADD COLUMN semantic TEXT NOT NULL DEFAULT 'association'")
          const prefCols = new Set((this.db.prepare('PRAGMA table_info(preferences)').all() as { name: string }[]).map(c => c.name))
          const addedQuarantine = !prefCols.has('quarantined')
          for (const ddl of [
            'source_message_id TEXT', 'priority INTEGER NOT NULL DEFAULT 0', 'chapter_id TEXT', 'paragraph_id TEXT',
            "reason TEXT NOT NULL DEFAULT ''", 'quarantined INTEGER NOT NULL DEFAULT 0', 'superseded_by TEXT', 'expires_at TEXT', 'overrides_id TEXT'
          ]) { const name = ddl.split(' ')[0]!; if (!prefCols.has(name)) this.db.exec('ALTER TABLE preferences ADD COLUMN ' + ddl) }
          // 旧全局规则无法区分作者手设与历史模型误记：保留原记录，先隔离待核，暂停跨书投放。
          if (addedQuarantine) this.db.exec("UPDATE preferences SET quarantined=1 WHERE scope='global'")
          // 只创建尚不存在的表/索引，不改已有记录。
          this.db.exec(SCHEMA)
        }
        if (version < 4) this.db.exec(SCHEMA_R431)
        this.db.exec("UPDATE meta SET value='" + FORMAT_VERSION + "' WHERE key IN ('schema_version','format_version')")
        if (this.faults.failMigrationOnce) { this.faults.failMigrationOnce = false; throw new StorageError('MIGRATION_INTERRUPTED', '模拟迁移中断：事务已回滚，旧库保持原版本') }
      })
    }
    // 已存在的 v4 库原位补齐 R44 表；幂等，不更改旧数据或版本号。
    this.transaction(() => { this.db.exec(SCHEMA_R44); this.db.exec(SCHEMA_R45) })
    // R46：草稿带客户端令牌，撤销/其他窗口旧回执只能用自己持有的令牌清理自己的草稿，不能误删后来写入的新草稿。
    try {
      const draftCols = new Set((this.db.prepare('PRAGMA table_info(r45_editor_drafts)').all() as { name: string }[]).map(c => c.name))
      if (!draftCols.has('draft_token')) this.db.exec('ALTER TABLE r45_editor_drafts ADD COLUMN draft_token TEXT')
    } catch { /* 只读或旧备份检查不阻塞现有功能 */ }
    // 增量修复：为既有库补齐 FTS 行号映射，使更新/删除按 rowid O(log n) 定位，避免按 UNINDEXED 列全表扫描导致长篇导入呈二次方退化。
    const hasMap = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='paragraph_fts_map'").get()
    if (!hasMap) this.db.exec('CREATE TABLE IF NOT EXISTS paragraph_fts_map (paragraph_id TEXT PRIMARY KEY, fts_rowid INTEGER NOT NULL UNIQUE)')
    const ftsN = Number((this.db.prepare('SELECT COUNT(*) AS n FROM paragraph_fts').get() as any)?.n ?? 0)
    const mapN = Number((this.db.prepare('SELECT COUNT(*) AS n FROM paragraph_fts_map').get() as any)?.n ?? 0)
    if (ftsN !== mapN) this.transaction(() => {
      this.db.exec('INSERT OR IGNORE INTO paragraph_fts_map(paragraph_id, fts_rowid) SELECT paragraph_id, rowid FROM paragraph_fts')
      this.db.exec('DELETE FROM paragraph_fts_map WHERE fts_rowid NOT IN (SELECT rowid FROM paragraph_fts)')
    })
  }
  get schemaVersion(): number {
    const r = this.db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as { value?: string } | undefined
    return Number(r?.value ?? 0)
  }
  /** 复用已编译语句：同步索引/事务循环原先每行重复 prepare 六次左右，缓存后仍走同一 SQLite 连接与事务。 */
  private stmt(sql: string): StatementSync {
    let s = this.stmtCache.get(sql)
    if (!s) {
      if (this.stmtCache.size >= 1000) this.stmtCache.clear()
      s = this.db.prepare(sql)
      this.stmtCache.set(sql, s)
    }
    return s
  }
  one<T = any>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined
  }
  all<T = any>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...params) as T[]
  }
  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number | bigint } {
    const r = this.stmt(sql).run(...params)
    return { changes: Number(r.changes), lastInsertRowid: r.lastInsertRowid }
  }
  exec(sql: string): void { this.db.exec(sql) }
  transaction<T>(fn: () => T): T {
    if (this.closed) throw new StorageError('STORE_CLOSED', '本地数据库连接已关闭')
    if (this.txDepth > 0) {
      this.txDepth++
      try { return fn() } finally { this.txDepth-- }
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.txDepth = 1
    try {
      const value = fn()
      if (this.faults.failNextCommit) {
        this.faults.failNextCommit = false
        throw new StorageError('DISK_WRITE_FAILED', '模拟写盘失败：事务已回滚，原文未改变')
      }
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* 事务可能已由 SQLite 回滚 */ }
      throw error
    } finally { this.txDepth = 0 }
  }
  /** 将二进制按内容标识完整写入 objects，校验长度与 SHA-256 后再供引用提交。 */
  putObject(bytes: Uint8Array, mime = 'application/octet-stream'): { sha256: string; size: number } {
    const digest = sha256(bytes), size = bytes.length
    const target = join(this.objectsDir, digest)
    if (existsSync(target) && statSync(target).size === size) return { sha256: digest, size }
    const tmp = target + '.' + newId('tmp') + '.part'
    // 用独占创建与 fsync 写完整临时文件，再原子改名；校验不一致则不提交。
    const handle = fs.openSync(tmp, 'wx', 0o600)
    try {
      fs.writeFileSync(handle, bytes)
      fs.fsyncSync(handle)
    } finally { fs.closeSync(handle) }
    const check = sha256(fs.readFileSync(tmp))
    if (check !== digest) { try { fs.unlinkSync(tmp) } catch {} throw new StorageError('OBJECT_CORRUPT', '附件写入校验失败，未提交引用') }
    fs.renameSync(tmp, target)
    return { sha256: digest, size }
  }
  getObject(sha256Hex: string): Buffer | undefined {
    if (!/^[0-9a-f]{64}$/.test(sha256Hex)) return undefined
    const p = join(this.objectsDir, sha256Hex)
    if (!existsSync(p)) return undefined
    const bytes = fs.readFileSync(p)
    if (sha256(bytes) !== sha256Hex) throw new StorageError('OBJECT_CORRUPT', '附件内容校验失败')
    return bytes
  }
  /** 一致性热备份到新目录（SQLite VACUUM INTO + objects）。目标必须不存在或为空。 */
  backupTo(targetDir: string): { dir: string; files: string[] } {
    const dir = resolve(targetDir)
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      const entries = fs.readdirSync(dir)
      if (entries.length) throw new StorageError('BACKUP_NOT_EMPTY', '备份目标必须为空目录或尚不存在')
    } else mkdirSync(dir, { recursive: true, mode: 0o700 })
    const dbOut = join(dir, 'storyos.sqlite3')
    // VACUUM INTO 要求目标不存在；若为空目录中已有空文件则先移除
    if (existsSync(dbOut)) {
      if (statSync(dbOut).size !== 0) throw new StorageError('BACKUP_NOT_EMPTY', '备份目标已有数据库文件')
      fs.unlinkSync(dbOut)
    }
    this.db.exec("VACUUM INTO '" + dbOut.replace(/'/g, "''") + "'")
    const objOut = join(dir, 'objects'); mkdirSync(objOut, { recursive: true, mode: 0o700 })
    const files = ['storyos.sqlite3']
    for (const name of fs.readdirSync(this.objectsDir)) {
      if (name.endsWith('.part')) continue
      copyFileSync(join(this.objectsDir, name), join(objOut, name)); files.push('objects/' + name)
    }
    // 备份清单记录生成时刻、库摘要、操作序号及偏好快照；用于恢复时识别“备份之后的新决定”，不是加密或签名。
    const prefs = this.all('SELECT id,work_id,scope,kind,content,active,quarantined,updated_at,op_id FROM preferences ORDER BY created_at, id').map((p: any) => ({ id: p.id, workId: p.work_id ?? null, scope: p.scope, kind: p.kind, content: p.content, active: Number(p.active), quarantined: Number(p.quarantined), updatedAt: p.updated_at, opId: p.op_id ?? null }))
    const opSeq = Number((this.one('SELECT COALESCE(MAX(seq),0) AS n FROM operations') as any)?.n || 0)
    const manifest = { format: 'storyos.backup.manifest', formatVersion: 1, createdAt: nowIso(), sqliteSha256: sha256(fs.readFileSync(dbOut)), opSeq, preferences: prefs }
    fs.writeFileSync(join(dir, 'backup-manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 }); files.push('backup-manifest.json')
    return { dir, files }
  }
  integrityCheck(): string {
    const rows = this.db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]
    return rows.map(r => r.integrity_check).join('; ')
  }
  close(): void { if (!this.closed) { this.closed = true; this.stmtCache.clear(); this.db.close() } }
}
