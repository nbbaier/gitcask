CREATE UNIQUE INDEX `jobs_active_repo_idx` ON `jobs` (`repo_id`) WHERE status IN ('queued', 'running');
