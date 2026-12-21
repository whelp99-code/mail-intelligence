-- Legacy revisions default to subject independently of the current policy.
ALTER TABLE precision_learning_policy_events
  ADD COLUMN scope TEXT NOT NULL DEFAULT 'subject'
  CHECK (scope IN ('subject', 'sender'));
