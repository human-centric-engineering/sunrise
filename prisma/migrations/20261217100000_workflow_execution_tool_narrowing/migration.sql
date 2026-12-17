-- t-1266: the person a chat turn was for, saved on a workflow run that
-- `run_workflow` started from chat, so the fork's tool narrowers apply to the
-- run's steps and still apply after an approval pause and resume
-- (.context/orchestration/chat.md, "Narrowing which tools each person is offered").
--
-- Nullable and unread for every existing row: a run with no value is not
-- narrowed, which is how every run behaved before. No backfill.
ALTER TABLE "ai_workflow_execution" ADD COLUMN "toolNarrowing" JSONB;
