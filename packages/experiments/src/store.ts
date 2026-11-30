import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Experiment, Hypothesis } from './types.js';

function parse<T>(value: string, label: string): T {
  try { return JSON.parse(value) as T; }
  catch { throw new Error(`Corrupt ${label} record`); }
}

export class ExperimentStore {
  private readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS hypotheses (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        program_id TEXT NOT NULL,
        status TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS experiments (
        id TEXT PRIMARY KEY,
        hypothesis_id TEXT NOT NULL REFERENCES hypotheses(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hypotheses_project ON hypotheses(project_id,updated_at);
      CREATE INDEX IF NOT EXISTS idx_experiments_hypothesis ON experiments(hypothesis_id,created_at);
    `);
  }

  createHypothesis(record: Hypothesis): void {
    this.db.prepare('INSERT INTO hypotheses (id,project_id,program_id,status,revision,updated_at,json) VALUES (?,?,?,?,?,?,?)')
      .run(record.id, record.projectId, record.programId, record.status, record.revision, record.updatedAt, JSON.stringify(record));
  }

  saveHypothesis(record: Hypothesis, expectedRevision: number): void {
    if (record.revision !== expectedRevision + 1) throw new Error('Hypothesis revision must advance by exactly one');
    const changed = this.db.prepare('UPDATE hypotheses SET project_id=?,program_id=?,status=?,revision=?,updated_at=?,json=? WHERE id=? AND revision=?')
      .run(record.projectId, record.programId, record.status, record.revision, record.updatedAt, JSON.stringify(record), record.id, expectedRevision);
    if (Number(changed.changes) !== 1) throw new Error('Hypothesis revision conflict');
  }

  getHypothesis(id: string): Hypothesis | undefined {
    const row = this.db.prepare('SELECT json FROM hypotheses WHERE id=?').get(id) as { json: string } | undefined;
    return row ? parse<Hypothesis>(row.json, 'hypothesis') : undefined;
  }

  listHypotheses(projectId?: string, limit = 100): Hypothesis[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Hypothesis limit must be between 1 and 1000');
    const rows = projectId === undefined
      ? this.db.prepare('SELECT json FROM hypotheses ORDER BY updated_at DESC LIMIT ?').all(limit) as { json: string }[]
      : this.db.prepare('SELECT json FROM hypotheses WHERE project_id=? ORDER BY updated_at DESC LIMIT ?').all(projectId, limit) as { json: string }[];
    return rows.map(row => parse<Hypothesis>(row.json, 'hypothesis'));
  }

  createExperiment(record: Experiment): void {
    this.db.prepare('INSERT INTO experiments (id,hypothesis_id,kind,status,created_at,json) VALUES (?,?,?,?,?,?)')
      .run(record.id, record.hypothesisId, record.kind, record.status, record.createdAt, JSON.stringify(record));
  }

  saveExperiment(record: Experiment): void {
    const changed = this.db.prepare('UPDATE experiments SET kind=?,status=?,json=? WHERE id=?')
      .run(record.kind, record.status, JSON.stringify(record), record.id);
    if (Number(changed.changes) !== 1) throw new Error(`Unknown experiment: ${record.id}`);
  }

  getExperiment(id: string): Experiment | undefined {
    const row = this.db.prepare('SELECT json FROM experiments WHERE id=?').get(id) as { json: string } | undefined;
    return row ? parse<Experiment>(row.json, 'experiment') : undefined;
  }

  listExperiments(hypothesisId?: string, limit = 100): Experiment[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Experiment limit must be between 1 and 1000');
    const rows = hypothesisId === undefined
      ? this.db.prepare('SELECT json FROM experiments ORDER BY created_at DESC LIMIT ?').all(limit) as { json: string }[]
      : this.db.prepare('SELECT json FROM experiments WHERE hypothesis_id=? ORDER BY created_at DESC LIMIT ?').all(hypothesisId, limit) as { json: string }[];
    return rows.map(row => parse<Experiment>(row.json, 'experiment'));
  }

  close(): void { this.db.close(); }
}
