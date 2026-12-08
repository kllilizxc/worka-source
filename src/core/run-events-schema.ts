/** DDL for run narration, shared by the execution worker and the backfill script. */
export const RUN_EVENTS_TABLE_DDL = `
    CREATE TABLE IF NOT EXISTS run_events (
      run_id TEXT NOT NULL REFERENCES execution_meta(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      stage TEXT NOT NULL,
      actor TEXT NOT NULL,
      text TEXT NOT NULL,
      evidence_json TEXT,
      at INTEGER NOT NULL,
      origin_device TEXT,
      origin_session TEXT,
      PRIMARY KEY (run_id, seq)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS run_outcome_consumers (id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS run_outcome_inbox (
      consumer TEXT NOT NULL REFERENCES run_outcome_consumers(id),
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      PRIMARY KEY (consumer, run_id, seq),
      FOREIGN KEY (run_id, seq) REFERENCES run_events(run_id, seq) ON DELETE CASCADE
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS run_outcome_enqueue AFTER INSERT ON run_events
      WHEN NEW.stage = 'outcome'
      BEGIN INSERT INTO run_outcome_inbox SELECT id, NEW.run_id, NEW.seq FROM run_outcome_consumers; END;
    CREATE INDEX IF NOT EXISTS run_events_at ON run_events(at DESC);
    CREATE INDEX IF NOT EXISTS run_events_stage_at ON run_events(stage, at DESC);
`

/** Event text and evidence count toward the execution payload budget. */
export const RUN_EVENTS_CAPACITY_DDL = `
    CREATE TRIGGER IF NOT EXISTS run_events_capacity_insert AFTER INSERT ON run_events
      BEGIN UPDATE execution_capacity SET actual_bytes = actual_bytes + (length(NEW.text) + length(coalesce(NEW.evidence_json, ''))) WHERE id = 1; END;
    CREATE TRIGGER IF NOT EXISTS run_events_capacity_delete AFTER DELETE ON run_events
      BEGIN UPDATE execution_capacity SET actual_bytes = actual_bytes + -(length(OLD.text) + length(coalesce(OLD.evidence_json, ''))) WHERE id = 1; END;
`
