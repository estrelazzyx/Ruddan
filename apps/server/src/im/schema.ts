import type { Db } from '../db.ts';

/** 在恢复时也检查任务记录，删除配置不代表所有已送达的任务都已结束。 */
export function prepareBots(db: Db): boolean {
  db.ensureSchema('im-bots', [`
    CREATE TABLE im_bindings(id TEXT PRIMARY KEY, revision TEXT NOT NULL, rules TEXT NOT NULL, keyfile TEXT NOT NULL);
    CREATE TABLE im_changes(command TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, request TEXT NOT NULL);
    CREATE TABLE im_inputs(id TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, event TEXT NOT NULL,
      actor TEXT NOT NULL, chat TEXT NOT NULL, action TEXT NOT NULL, content TEXT, state TEXT NOT NULL, at INTEGER NOT NULL,
      thread TEXT, UNIQUE(binding,event));
    CREATE INDEX im_input_time ON im_inputs(binding,at);
    CREATE TABLE im_jobs(thread TEXT PRIMARY KEY REFERENCES threads(id), binding TEXT NOT NULL, revision TEXT NOT NULL,
      chat TEXT NOT NULL, actor TEXT NOT NULL, input TEXT NOT NULL UNIQUE, active INTEGER NOT NULL, cursor INTEGER NOT NULL);
    CREATE INDEX im_jobs_active ON im_jobs(binding,active);
    CREATE TABLE im_choices(token TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, chat TEXT NOT NULL,
      thread TEXT NOT NULL, item TEXT NOT NULL UNIQUE, expiry INTEGER NOT NULL, claimed TEXT);
    CREATE TABLE im_outputs(id TEXT PRIMARY KEY, binding TEXT NOT NULL, revision TEXT NOT NULL, chat TEXT NOT NULL,
      thread TEXT, action TEXT NOT NULL, content TEXT, state TEXT NOT NULL, at INTEGER NOT NULL, token TEXT, dedupe TEXT UNIQUE);
    CREATE INDEX im_output_time ON im_outputs(binding,at);
  `, `
    ALTER TABLE im_inputs ADD COLUMN source_message TEXT;
    CREATE UNIQUE INDEX im_input_source ON im_inputs(binding,source_message) WHERE source_message IS NOT NULL;
    CREATE INDEX im_queued_outputs ON im_outputs(state) WHERE state='queued';
    CREATE INDEX im_queued_inputs ON im_inputs(state) WHERE state='queued';
  `, `
    ALTER TABLE im_jobs ADD COLUMN task_ref TEXT;
    ALTER TABLE im_jobs ADD COLUMN outcome TEXT;
    -- 既有任务可能是在隐私模式下派发的，升级后不为它们补发编号。
    CREATE UNIQUE INDEX im_job_reference ON im_jobs(task_ref) WHERE task_ref IS NOT NULL;
    CREATE INDEX im_job_sender ON im_jobs(binding,revision,chat,actor);
    ALTER TABLE im_outputs ADD COLUMN expose_ref INTEGER NOT NULL DEFAULT 0;
  `, `
    CREATE TABLE im_run_guards (
      input TEXT PRIMARY KEY, binding TEXT NOT NULL, event TEXT NOT NULL, source_message TEXT,
      received INTEGER NOT NULL, ended INTEGER, UNIQUE(binding,event), UNIQUE(binding,source_message)
    );
  `]);
  return !!db.raw.prepare(`SELECT 1 WHERE EXISTS (SELECT 1 FROM im_bindings)
    OR EXISTS (SELECT 1 FROM im_inputs)
    OR EXISTS (SELECT 1 FROM im_jobs)
    OR EXISTS (SELECT 1 FROM im_outputs)
    OR EXISTS (SELECT 1 FROM im_choices)
    OR EXISTS (SELECT 1 FROM im_run_guards)`).get();
}
