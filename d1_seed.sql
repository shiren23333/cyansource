-- 空站初始化：只灌设置，不含任何应用数据。
-- passwordHash 留空：首次打开后台时页面会引导设置管理员密码，设置后初始化入口自动关闭。
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS apps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '', type NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '', versionDate TEXT NOT NULL DEFAULT '',
  versionDescription TEXT NOT NULL DEFAULT '', lock INTEGER NOT NULL DEFAULT 0,
  downloadURL TEXT NOT NULL DEFAULT '', isLanZouCloud INTEGER NOT NULL DEFAULT 0,
  iconURL TEXT NOT NULL DEFAULT '', tintColor TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0, bundleIdentifier TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '', linkStatus TEXT NOT NULL DEFAULT '',
  linkCheckedAt TEXT NOT NULL DEFAULT '', linkError TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  iconStatus TEXT NOT NULL DEFAULT '',
  iconCheckedAt TEXT NOT NULL DEFAULT '',
  iconError TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS udids (
  udid TEXT PRIMARY KEY, hits INTEGER NOT NULL DEFAULT 0, ips INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL DEFAULT '',
  first_ts INTEGER NOT NULL DEFAULT 0, last_ts INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ip_seen (
  ip TEXT NOT NULL, udid TEXT NOT NULL, ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, udid)
);
CREATE TABLE IF NOT EXISTS access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
  ip TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT '', udid TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL, remember INTEGER NOT NULL DEFAULT 1);

INSERT OR IGNORE INTO settings(key, value) VALUES
  ('name', '我的应用源'),
  ('message', '欢迎使用。' || char(10) || '本机 UDID：{udid}' || char(10) || '最近刷新：{refresh}' || char(10) || '新增 {newCount} 个，更新 {updatedCount} 个，共 {appsCount} 个应用。'),
  ('identifier', 'com.example.mysource'),
  ('sourceURL', 'YOUR-DOMAIN/source.json'),
  ('sourceicon', 'YOUR-DOMAIN/sourceicon.jpg'),
  ('payURL', ''),
  ('unlockURL', ''),
  ('subtitle', ''),
  ('description', ''),
  ('website', ''),
  ('tintColor', '14B8A6'),
  ('passwordHash', ''),
  ('maxIpsPerUdid', '5'),
  ('maxUdidsPerIp', '10'),
  ('sourceKey', ''),
  ('syncUrl', ''),
  ('syncUrls', ''),
  ('syncEnabled', '0'),
  ('lastSyncAt', ''),
  ('lastSyncResult', ''),
  ('refreshTime', ''),
  ('linkAutoScanEnabled', '1'),
  ('linkAutoScanHour', '3');

-- 后台全量扫描任务与分片记账（队列并行消费时原子计数、防重试重复计数）
CREATE TABLE IF NOT EXISTS link_scan_jobs (
  id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'running',
  mode TEXT NOT NULL DEFAULT 'queue',
  total INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0, dead INTEGER NOT NULL DEFAULT 0,
  unknown INTEGER NOT NULL DEFAULT 0, skipped_dead INTEGER NOT NULL DEFAULT 0,
  total_shards INTEGER NOT NULL DEFAULT 0, done_shards INTEGER NOT NULL DEFAULT 0,
  after_id INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
  finished_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS link_scan_shards (
  job_id TEXT NOT NULL, shard_idx INTEGER NOT NULL,
  PRIMARY KEY (job_id, shard_idx)
);

-- 失效黑名单：因直链失效被删除的名称+链接，同步/导入不再加回
CREATE TABLE IF NOT EXISTS dead_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL DEFAULT '',
  downloadURL TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  deletedAt TEXT NOT NULL DEFAULT '',
  UNIQUE(name, downloadURL)
);

-- 登录防爆破：同 IP 连续失败锁定
CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT PRIMARY KEY, fails INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT ''
);
-- 操作日志：关键操作审计（不记录密码/Token/密钥），保留 90 天/最近 5000 条
CREATE TABLE IF NOT EXISTS op_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL,
  ip TEXT NOT NULL DEFAULT '', action TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT ''
);
-- 额度用量估算：每日计数器（北京时间自然日）
CREATE TABLE IF NOT EXISTS usage_daily (
  date TEXT PRIMARY KEY, d1_writes INTEGER NOT NULL DEFAULT 0,
  d1_reads INTEGER NOT NULL DEFAULT 0, worker_requests INTEGER NOT NULL DEFAULT 0,
  queue_ops INTEGER NOT NULL DEFAULT 0, source_pulls INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT ''
);
