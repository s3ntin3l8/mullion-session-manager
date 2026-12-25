// #4490 — what the queue order reads beside a task's own columns, as columns of a
// query on `tasks`: the claim order and the board's task rows share them.
import { sql } from "drizzle-orm";
import { tasks } from "../db/schema.js";

export const projectPriorityColumn = sql<
  "high" | "low" | null
>`(select priority from projects where projects.id = ${tasks}.project_id)`;

/** Epoch ms: when the task's epic was marked "Do next". */
export const epicDoNextAtColumn = sql<
  number | null
>`(select marked_at from epic_marks where epic_marks.repo = lower(${tasks}.parent_issue_repo) and epic_marks.issue_number = ${tasks}.parent_issue_number)`;
