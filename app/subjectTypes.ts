// Leaf module (no imports): the canonical escalation subject kinds, shared by app/userTasks.ts and
// app/listFilters.ts without coupling their import graphs.

/** The canonical domain subject kinds an escalation row can carry (`user_tasks.subject_type`). The ONE
 *  source: `UserTaskContext.subjectType` and the `/escalations?kind=` filter enum
 *  (`ESCALATION_KIND_VALUES`, app/listFilters.ts) both derive from it, so a new subject kind (e.g.
 *  `triage`, issue #1157) can never be listed yet unfilterable. */
export const USER_TASK_SUBJECT_TYPES = ["feature", "plan", "pr", "delivery", "agent", "friction", "triage", "release"] as const;
export type UserTaskSubjectType = (typeof USER_TASK_SUBJECT_TYPES)[number];
