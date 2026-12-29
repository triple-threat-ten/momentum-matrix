-- HALO° sync: housekeeping.
--
-- Deleting a task leaves a small "deleted" marker online, so that a device that was
-- offline learns about it. After a while the marker is no longer useful.
-- Run by hand in the Supabase SQL Editor, every few months at most.
--
-- Limit: a device that hasn't been opened for more than 30 days keeps its old copy
-- of a purged task, and could send it back if you edit it there.

-- 1. Look first: how many markers would go?
select count(*) as markers_to_remove
from public.records
where deleted and updated_at < now() - interval '30 days';

-- 2. Then remove them (delete the two dashes in front of each line, and run):
-- delete from public.records
-- where deleted and updated_at < now() - interval '30 days';
