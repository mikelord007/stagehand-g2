-- Demo / replay mode was removed. Drop the scripted replay data it produced and the columns that marked it.

DELETE FROM alerts
WHERE json_extract(data_json, '$.isReplay') = 1
   OR EXISTS (SELECT 1 FROM json_each(alerts.data_json, '$.evidence') WHERE json_extract(value, '$.isReplay') = 1);

DELETE FROM saved_questions
WHERE EXISTS (SELECT 1 FROM json_each(saved_questions.data_json, '$.evidence') WHERE json_extract(value, '$.isReplay') = 1);

DELETE FROM clusters
WHERE EXISTS (SELECT 1 FROM json_each(clusters.data_json, '$.members') WHERE json_extract(value, '$.isReplay') = 1);

DELETE FROM messages WHERE is_replay = 1 OR platform = 'replay';

DELETE FROM session_events WHERE type = 'replay_started';

ALTER TABLE messages DROP COLUMN is_replay;
ALTER TABLE sessions DROP COLUMN is_demo;
