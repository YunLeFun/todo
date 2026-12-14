-- 共享清单成员头像 URL 缓存（来自统一账号 OIDC picture，可空）

ALTER TABLE shared_user_profiles
  ADD COLUMN avatar_url TEXT;
