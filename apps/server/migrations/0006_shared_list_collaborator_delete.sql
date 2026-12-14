-- 共享清单协作者删除权限开关（默认关闭，仅拥有者可切换）

ALTER TABLE shared_lists
  ADD COLUMN allow_collaborator_delete INTEGER NOT NULL DEFAULT 0 CHECK (allow_collaborator_delete IN (0, 1));
