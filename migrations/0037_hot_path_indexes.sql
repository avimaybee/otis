-- Migration: 0037_hot_path_indexes.sql
-- Missing composite indexes for agent execution, transcript loading,
-- run hydration, clarification lookup, and outbox delivery hot paths.

CREATE INDEX IF NOT EXISTS idx_outbox_dest_status_ws_created
  ON outbox(destination, status, workspace_id, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_clarifications_ws_chat_status
  ON pending_clarifications(workspace_id, chat_id, status);
CREATE INDEX IF NOT EXISTS idx_pending_clarifications_ws_run_status
  ON pending_clarifications(workspace_id, run_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_runs_ws_chat_status
  ON agent_runs(workspace_id, chat_id, status);
CREATE INDEX IF NOT EXISTS idx_chat_messages_ws_chat_seq
  ON chat_messages(workspace_id, chat_id, sequence);
CREATE INDEX IF NOT EXISTS idx_chat_messages_ws_run
  ON chat_messages(workspace_id, run_id);
CREATE INDEX IF NOT EXISTS idx_run_steps_ws_run_step
  ON run_steps(workspace_id, run_id, step_index);
CREATE INDEX IF NOT EXISTS idx_run_activity_ws_chat_cursor
  ON run_activity(workspace_id, chat_id, cursor);
CREATE INDEX IF NOT EXISTS idx_run_activity_ws_run_cursor
  ON run_activity(workspace_id, run_id, cursor DESC);
CREATE INDEX IF NOT EXISTS idx_action_receipts_ws_run
  ON action_receipts(workspace_id, run_id);
CREATE INDEX IF NOT EXISTS idx_action_receipts_ws_source_msg
  ON action_receipts(workspace_id, source_message_id);
CREATE INDEX IF NOT EXISTS idx_msg_img_attach_ws_msg
  ON message_image_attachments(workspace_id, chat_message_id, position);
CREATE INDEX IF NOT EXISTS idx_msg_doc_attach_ws_msg
  ON message_document_attachments(workspace_id, chat_message_id, position);
CREATE INDEX IF NOT EXISTS idx_memory_entries_ws_scope_status_obs
  ON memory_entries(workspace_id, scope, status, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbox_dest_status_last_attempt
  ON outbox(destination, status, last_attempt_at);
CREATE INDEX IF NOT EXISTS idx_reminders_status_remind_at
  ON reminders(status, remind_at);
CREATE INDEX IF NOT EXISTS idx_reminder_rule_cursors_dirty_due
  ON reminder_rule_cursors(dirty, next_due);
CREATE INDEX IF NOT EXISTS idx_member_settings_brief_due
  ON member_settings(brief_enabled, brief_next_due_utc);
CREATE INDEX IF NOT EXISTS idx_entity_aliases_ws_lower_alias
  ON entity_aliases(workspace_id, LOWER(alias));
