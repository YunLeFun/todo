-- 为共享清单增加置顶标签分组元数据（group_tags_json，默认为空数组）
ALTER TABLE shared_lists ADD COLUMN group_tags_json TEXT NOT NULL DEFAULT '[]';
