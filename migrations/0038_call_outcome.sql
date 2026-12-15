-- Twilio reports "completed" for calls picked up by voicemail, call screening
-- or carrier spam filters (2026-12-13: low calls "completed" in ~13s, nobody
-- heard them). Keep how long the call lasted and who answered it (Twilio AMD)
-- so a call that never reached a person can be told apart.
ALTER TABLE message_log ADD COLUMN call_duration INTEGER;
ALTER TABLE message_log ADD COLUMN answered_by TEXT;
