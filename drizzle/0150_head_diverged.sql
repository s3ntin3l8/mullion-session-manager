-- needs_human_reason is unconstrained SQLite TEXT. Adding head-diverged
-- changes the Drizzle enum without rebuilding the tasks table.
SELECT 1;
