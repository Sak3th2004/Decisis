// Forge SQL schema (architecture §4). Migrations are additive only: never edit or reorder a shipped entry.
// Every statement is idempotent so a retried run is a no-op.

export const MIGRATIONS: ReadonlyArray<readonly [name: string, ddl: string]> = [
  [
    'v001_decisions',
    `CREATE TABLE IF NOT EXISTS decisions (
      id VARCHAR(36) PRIMARY KEY,
      seq INT NOT NULL,
      title VARCHAR(255) NOT NULL,
      statement TEXT NOT NULL,
      rationale TEXT NULL,
      alternatives JSON NULL,
      status VARCHAR(16) NOT NULL,
      scope JSON NOT NULL,
      owner_account_id VARCHAR(128) NULL,
      decided_at DATETIME NULL,
      superseded_by VARCHAR(36) NULL,
      confidence DECIMAL(4,3) NOT NULL DEFAULT 1.000,
      health_score DECIMAL(5,2) NULL,
      version INT NOT NULL DEFAULT 1,
      content_hash CHAR(64) NOT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      UNIQUE KEY uq_seq (seq),
      KEY ix_status (status),
      KEY ix_hash (content_hash),
      KEY ix_updated (updated_at, id)
    )`,
  ],
  [
    'v002_decision_sources',
    `CREATE TABLE IF NOT EXISTS decision_sources (
      id VARCHAR(36) PRIMARY KEY,
      decision_id VARCHAR(36) NOT NULL,
      source_type VARCHAR(24) NOT NULL,
      product_ref VARCHAR(128) NOT NULL,
      local_id VARCHAR(128) NULL,
      url VARCHAR(1024) NOT NULL,
      excerpt TEXT NOT NULL,
      author_account_id VARCHAR(128) NULL,
      captured_at DATETIME NOT NULL,
      UNIQUE KEY uq_src (source_type, product_ref, local_id),
      KEY ix_decision (decision_id)
    )`,
  ],
  [
    'v003_guard_predicates',
    `CREATE TABLE IF NOT EXISTS guard_predicates (
      id VARCHAR(36) PRIMARY KEY,
      decision_id VARCHAR(36) NOT NULL,
      polarity VARCHAR(10) NOT NULL,
      subject VARCHAR(255) NOT NULL,
      subject_terms JSON NOT NULL,
      action_terms JSON NOT NULL,
      condition_text TEXT NULL,
      quote TEXT NOT NULL,
      KEY ix_decision (decision_id)
    )`,
  ],
  [
    'v004_decision_links',
    `CREATE TABLE IF NOT EXISTS decision_links (
      decision_id VARCHAR(36) NOT NULL,
      target_type VARCHAR(16) NOT NULL,
      target_ref VARCHAR(128) NOT NULL,
      relation VARCHAR(16) NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (decision_id, target_type, target_ref, relation),
      KEY ix_target (target_type, target_ref)
    )`,
  ],
  [
    'v005_conflicts',
    `CREATE TABLE IF NOT EXISTS conflicts (
      id VARCHAR(36) PRIMARY KEY,
      decision_id VARCHAR(36) NOT NULL,
      decision_version INT NOT NULL,
      issue_key VARCHAR(64) NOT NULL,
      issue_text_hash CHAR(64) NOT NULL,
      verdict VARCHAR(12) NOT NULL,
      confidence DECIMAL(4,3) NOT NULL,
      verified TINYINT(1) NOT NULL,
      decision_quote TEXT NOT NULL,
      work_item_quote TEXT NOT NULL,
      explanation TEXT NOT NULL,
      state VARCHAR(16) NOT NULL,
      resolved_by VARCHAR(128) NULL,
      resolution_note TEXT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      UNIQUE KEY uq_eval (decision_id, decision_version, issue_key, issue_text_hash),
      KEY ix_issue (issue_key),
      KEY ix_state (state)
    )`,
  ],
  [
    'v006_decision_events',
    `CREATE TABLE IF NOT EXISTS decision_events (
      id VARCHAR(36) PRIMARY KEY,
      decision_id VARCHAR(36) NOT NULL,
      type VARCHAR(24) NOT NULL,
      actor_account_id VARCHAR(128) NULL,
      payload JSON NOT NULL,
      created_at DATETIME NOT NULL,
      KEY ix_decision_time (decision_id, created_at)
    )`,
  ],
  [
    'v007_term_postings',
    `CREATE TABLE IF NOT EXISTS term_postings (
      term VARCHAR(64) NOT NULL,
      decision_id VARCHAR(36) NOT NULL,
      field VARCHAR(12) NOT NULL,
      tf SMALLINT NOT NULL,
      PRIMARY KEY (term, decision_id, field),
      KEY ix_decision (decision_id)
    )`,
  ],
  [
    'v008_doc_stats',
    `CREATE TABLE IF NOT EXISTS doc_stats (
      decision_id VARCHAR(36) PRIMARY KEY,
      len_title SMALLINT NOT NULL,
      len_statement SMALLINT NOT NULL,
      len_predicate SMALLINT NOT NULL,
      len_rationale SMALLINT NOT NULL
    )`,
  ],
  [
    'v009_corpus_stats',
    `CREATE TABLE IF NOT EXISTS corpus_stats (
      k VARCHAR(32) PRIMARY KEY,
      v DOUBLE NOT NULL
    )`,
  ],
  [
    'v010_llm_usage',
    `CREATE TABLE IF NOT EXISTS llm_usage (
      day DATE NOT NULL,
      purpose VARCHAR(16) NOT NULL,
      model VARCHAR(80) NOT NULL,
      input_tokens BIGINT NOT NULL,
      output_tokens BIGINT NOT NULL,
      calls INT NOT NULL,
      PRIMARY KEY (day, purpose, model)
    )`,
  ],
  [
    'v011_doc_stats_indexed_version',
    // decision version the postings were built from: lets the indexer skip duplicate or stale re-index requests
    'ALTER TABLE doc_stats ADD COLUMN IF NOT EXISTS indexed_version INT NOT NULL DEFAULT 0',
  ],
  [
    'v012_spend_ledger',
    // single row (id = 1): lifetime AI spend and in-flight reservations, micro-USD; reserved_at is epoch ms
    `CREATE TABLE IF NOT EXISTS spend_ledger (
      id TINYINT PRIMARY KEY,
      spent_micros BIGINT NOT NULL,
      reserved_micros BIGINT NOT NULL,
      reserved_at BIGINT NOT NULL
    )`,
  ],
  [
    'v013_source_context_hash',
    // hash of the heading path + surrounding text the decision was last enriched with (null = never enriched)
    'ALTER TABLE decision_sources ADD COLUMN IF NOT EXISTS context_hash CHAR(64) NULL',
  ],
  [
    'v014_source_refreshed_at',
    // last context-driven re-enrichment attempt for this source: throttles re-enrichment to once per 24 h
    'ALTER TABLE decision_sources ADD COLUMN IF NOT EXISTS refreshed_at DATETIME NULL',
  ],
  [
    'v015_decision_search_terms',
    // enrichment-written words engineers use for work this decision governs (document expansion for retrieval)
    'ALTER TABLE decisions ADD COLUMN IF NOT EXISTS search_terms JSON NULL',
  ],
  [
    'v016_doc_stats_len_keywords',
    'ALTER TABLE doc_stats ADD COLUMN IF NOT EXISTS len_keywords SMALLINT NOT NULL DEFAULT 0',
  ],
];
