-- Per-customer alert plan (src/lib/plans.ts). Lows and low calls are the
-- same on every plan; plans differ in how routine in-range updates and highs
-- are delivered, which is where nearly all Twilio cost goes.
-- New customers default to 'essential'. Felipe keeps exactly today's
-- behaviour (WhatsApp updates on his own interval, highs every 5 minutes).
ALTER TABLE customers ADD COLUMN alert_plan TEXT NOT NULL DEFAULT 'essential'
  CHECK (alert_plan IN ('essential', 'family', 'close_watch'));
UPDATE customers SET alert_plan = 'close_watch' WHERE id = 'felipe-internal';
