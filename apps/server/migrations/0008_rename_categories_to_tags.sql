-- 将存量个人待办与共享待办 JSON 中的 categories 键迁移为 tags（幂等）

UPDATE todo_records
SET value_json = CASE
  WHEN json_type(value_json, '$.tags') IS NULL AND json_type(value_json, '$.categories') = 'array'
    THEN json_remove(json_set(value_json, '$.tags', json(json_extract(value_json, '$.categories'))), '$.categories')
  ELSE json_remove(value_json, '$.categories')
END
WHERE kind = 'task'
  AND value_json IS NOT NULL
  AND json_type(value_json, '$.categories') IS NOT NULL;

UPDATE shared_tasks
SET value_json = CASE
  WHEN json_type(value_json, '$.tags') IS NULL
    AND json_type(value_json, '$.categories') = 'array'
    AND json_array_length(value_json, '$.categories') > 0
    THEN json_remove(json_set(value_json, '$.tags', json(json_extract(value_json, '$.categories'))), '$.categories')
  ELSE json_remove(value_json, '$.categories')
END
WHERE value_json IS NOT NULL
  AND json_type(value_json, '$.categories') IS NOT NULL;
