-- §129 t-1259: an agent's switch to send attachments the LLM privacy layer
-- cannot read as they were uploaded, under `pseudonymise` and `redact`,
-- instead of ending the turn (.context/privacy/llm-privacy-layer.md,
-- "What cannot be read"). Off for every agent, existing ones included, so
-- applying this changes nothing a turn does.
ALTER TABLE "ai_agent" ADD COLUMN "sendUncheckedAttachments" BOOLEAN NOT NULL DEFAULT false;
