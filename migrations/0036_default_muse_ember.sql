-- Replace only the previous workspace default. Explicit chat selections,
-- other workspace choices, and historical/in-flight run snapshots are untouched.
UPDATE workspace_settings
SET default_model = 'muse-ember-1.1'
WHERE default_model = 'muse-13';
