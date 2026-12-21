ALTER TABLE precision_learning_policies
  ADD COLUMN scope TEXT NOT NULL DEFAULT 'subject'
  CHECK (scope IN ('subject', 'sender'))
  CHECK (scope <> 'sender' OR json(subject_tokens_json) = '[]');
