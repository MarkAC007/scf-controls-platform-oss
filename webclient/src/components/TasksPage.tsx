// SPDX-License-Identifier: AGPL-3.0-only
import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { toast } from 'react-hot-toast';
import { apiClient } from '../data/apiClient';
import { listMeasurementTasks, type MeasurementTask } from '../data/securityObjectivesApi';
import { useOrgRoleState } from '../hooks/useHasOrgRole';
import { useIsmsMetrics } from '../hooks/useSecurityObjectives';
import AppLink from './AppLink';
import LogValueModal from './isms/objectives/LogValueModal';
import { useOrgMemberTypes } from '../hooks/useOrgMemberTypes';
import { useTaskTeamOwnership } from '../hooks/useTaskTeamOwnership';
import TaskOwningTeamBadge from './TaskOwningTeamBadge';
import TaskDetailPage, { type TaskForDetail } from './TaskDetailPage';
import { TaskCreationModal } from './TaskCreationModal';
import TaskStatusSelect from './tasks/TaskStatusSelect';
import TaskBulkBar from './tasks/TaskBulkBar';
import WontDoDialog from './tasks/WontDoDialog';
import CompleteWithOpenStepsDialog from './tasks/CompleteWithOpenStepsDialog';
import TaskChecklistMark from './tasks/TaskChecklistMark';
import TaskBoard from './tasks/TaskBoard';
import { DUE_TONE_CLASS, priorityClass, statusBadgeClass, typeClass } from './tasks/taskClasses';
import {
  readAppLocation,
  replaceSearch,
  withTaskList,
  TASK_SORT_KEYS,
  type TaskListState,
  type TaskSortKey,
  type TaskSortDir,
} from '../data/appUrl';
import {
  MEASUREMENT_TYPE,
  PRIORITY_LABELS,
  STATUS_LABELS,
  TASK_TYPE_LABELS,
  asksBeforeCompleting,
  countTasksByStatus,
  countTasksWithUncheckedSteps,
  dueText,
  formatTaskDate,
  formatTaskMoment,
  getDaysUntilDue,
  initialsOf,
  isClosedStatus,
  isTaskOverdue,
  personName,
  taskErrorMessage,
  taskMatchesSearch,
  uncheckedSteps,
} from '../data/taskModel';
import {
  BOARD_COLUMNS,
  LIST_PAGE_SIZE,
  URGENCY_LABELS,
  bulkSummary,
  groupByBoardColumn,
  groupByUrgency,
  pageOf,
  runBulk,
  type UrgencyGroup,
} from '../data/taskViews';

// The list's own tests, and the callers that sort or flag tasks elsewhere, import these from here.
export { getDaysUntilDue, isTaskOverdue };

interface Task {
  id: string;
  /** The task's number inside its organisation, and how it is shown (TSK-0142). */
  task_number?: number | null;
  display_id?: string | null;
  evidence_tracking_id: string;
  evidence_id: string;
  task_type: string;
  title: string;
  description?: string;
  priority: string;
  due_date: string;
  status: string;
  assigned_user_id?: string;
  /** Null or absent means the task inherits its evidence item's team (#822 §6). */
  owning_team_id?: string | null;
  completed_date?: string;
  completion_notes?: string;
  /** When the task was minted (server timestamp). */
  created_at?: string | null;
  dependencies?: string[];
  attachments?: any[];
  frequency?: string;
  collecting_system?: string;
  method_of_collection?: string;
  owner?: string;
  /** The person doing the task, when one is named; the team stays its owner. */
  assigned_user?: {
    id: string;
    email: string;
    display_name: string;
  } | null;
  /** Its checklist steps and how many are ticked: "2/5" under the title, and the question before completing. */
  checklist_total?: number | null;
  checklist_done?: number | null;
}

interface TasksPageProps {
  onNavigateToEvidence: (evidenceId: string) => void;
  organizationId: string;
  /** The task id to show in detail, from ?task= URL param. null = list view. */
  taskItem?: string | null;
  /** Called when user opens/closes/pages the detail. App owns push/replace decision. */
  onTaskItemChange?: (id: string | null) => void;
}

// ── Column sorting ─────────────────────────────────────────────────────────
type SortKey = TaskSortKey;
type SortDir = TaskSortDir;

/** The sort control's choices, in the order a person would reach for them. */
const SORT_LABELS: Record<SortKey, string> = {
  due: 'Due date',
  title: 'Title',
  status: 'Status',
  priority: 'Priority',
  team: 'Team',
  type: 'Type',
  evidence: 'Evidence item',
  created: 'Created',
};
const SORT_ORDER: SortKey[] = ['due', 'title', 'status', 'priority', 'team', 'type', 'evidence', 'created'];

const PRIORITY_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, critical: 4 };
const STATUS_RANK: Record<string, number> = { not_started: 0, in_progress: 1, completed: 2, wont_do: 3 };

const dateValue = (value?: string | null) => (value ? new Date(value).getTime() : Number.NaN);

/** Resolves a task to the team name shown in its TEAM cell ('' when none). */
export type TeamNameOf = (task: Task) => string;

/** Compare two tasks on one column. A NaN result means a missing date; sortTasks orders those last. */
function compareTasks(a: Task, b: Task, key: SortKey, teamNameOf?: TeamNameOf): number {
  switch (key) {
    case 'team': return (teamNameOf?.(a) || '').localeCompare(teamNameOf?.(b) || '');
    case 'evidence': return (a.evidence_id || '').localeCompare(b.evidence_id || '');
    case 'title': return (a.title || '').localeCompare(b.title || '');
    case 'type': return (a.task_type || '').localeCompare(b.task_type || '');
    case 'status': return (STATUS_RANK[a.status] ?? 99) - (STATUS_RANK[b.status] ?? 99);
    case 'priority': return (PRIORITY_RANK[a.priority] ?? 0) - (PRIORITY_RANK[b.priority] ?? 0);
    case 'due': return dateValue(a.due_date) - dateValue(b.due_date);
    case 'created': return dateValue(a.created_at) - dateValue(b.created_at);
  }
}

export function sortTasks<T extends Task>(rows: T[], key: SortKey, dir: SortDir, teamNameOf?: TeamNameOf): T[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const result = compareTasks(a, b, key, teamNameOf);
    if (Number.isNaN(result)) {
      // At least one side has no value. Missing goes last regardless of
      // direction; two missing values are equal so the sort stays stable.
      const aMissing = key === 'created' ? !a.created_at : !a.due_date;
      const bMissing = key === 'created' ? !b.created_at : !b.due_date;
      if (aMissing && bMissing) return 0;
      return aMissing ? 1 : -1;
    }
    return result * sign;
  });
}

/** A row of the list: an evidence task, or a measurement task carried in a task's shape for sorting. */
type ListRow = Task & { measurement?: MeasurementTask };

function measurementAsRow(m: MeasurementTask): ListRow {
  return {
    id: m.id,
    evidence_tracking_id: '',
    evidence_id: m.ref,
    task_type: MEASUREMENT_TYPE,
    title: m.title,
    priority: '',
    due_date: m.due_date,
    status: m.status,
    owning_team_id: m.owning_team_id,
    created_at: null,
    completed_date: m.completed_date ?? undefined,
    measurement: m,
  };
}

/**
 * Measurement rows into the server's due-date order, without reordering the evidence tasks.
 * A measurement row goes before the first evidence task due later, or with no due date.
 */
export function mergeByDueDate(evidence: Task[], measures: MeasurementTask[]): ListRow[] {
  const queue = [...measures].sort((a, b) => a.due_date.localeCompare(b.due_date));
  const out: ListRow[] = [];
  let j = 0;
  for (const task of evidence) {
    while (j < queue.length && (!task.due_date || queue[j].due_date < task.due_date.slice(0, 10))) {
      out.push(measurementAsRow(queue[j++]));
    }
    out.push(task);
  }
  while (j < queue.length) out.push(measurementAsRow(queue[j++]));
  return out;
}

/** A measurement row answers the same search as an evidence task, plus its metric's name. */
function matchesMeasurementSearch(m: MeasurementTask, query: string): boolean {
  return taskMatchesSearch(
    { title: m.title, description: m.metric_name, evidence_id: m.ref, status: m.status, task_type: MEASUREMENT_TYPE },
    query,
    m.owning_team_name || m.owner_name || '',
  );
}

/** The objectives register's log-value form, for the task's objective and period. */
function MeasurementLogValue({ organizationId, task, onClose, onLogged }: {
  organizationId: string;
  task: MeasurementTask;
  onClose: () => void;
  onLogged: () => void;
}) {
  const metrics = useIsmsMetrics(organizationId);
  const objective = metrics.data?.items.find(o => o.id === task.objective_id);
  const missing = metrics.isError || (metrics.isSuccess && !objective);
  useEffect(() => {
    if (missing) {
      toast.error(`${task.ref} could not be opened.`);
      onClose();
    }
  }, [missing, task.ref, onClose]);
  if (!objective) return null;
  return (
    <LogValueModal
      organizationId={organizationId}
      objective={objective}
      periodStart={task.period_start}
      onLogged={onLogged}
      onClose={onClose}
    />
  );
}

/** Opens a row from anywhere on it, except from a control of its own or while text is being selected. */
function openRowFromClick(event: React.MouseEvent<HTMLElement>) {
  const target = event.target as HTMLElement;
  if (target.closest('button, a, input, select, textarea, label')) return;
  if (window.getSelection()?.toString()) return;
  event.currentTarget.querySelector<HTMLElement>('.tasks-row-title-btn')?.click();
}

/**
 * A measurement task's row. It lines up with the evidence rows' columns and has one action,
 * "Log value": no edit, status, select, assign or delete control. The row opens its metric.
 */
function MeasurementTaskRow({ task, canLog, onLog }: { task: MeasurementTask; canLog: boolean; onLog: () => void }) {
  const done = task.status === 'completed';
  const isOverdue = isTaskOverdue(task);
  const due = dueText(getDaysUntilDue(task.due_date), done);
  return (
    <div
      className={`tasks-row tasks-row--measurement${isOverdue ? ' tasks-row--overdue' : ''}`}
      role="listitem"
      data-testid={`measurement-row-${task.id}`}
    >
      <div className="tasks-row-main" onClick={openRowFromClick}>
        <div className="tasks-col-select" />
        <div className="tasks-col-task">
          <AppLink to={{ kind: 'isms-metric', id: task.objective_id }} className="tasks-row-title tasks-row-title-btn">
            <span className="tasks-row-title-text">{task.title}</span>
          </AppLink>
          <div className="tasks-row-sub">
            <span className="tasks-evidence-id">{task.ref}</span>
            <span className={typeClass(MEASUREMENT_TYPE)}>{TASK_TYPE_LABELS[MEASUREMENT_TYPE]}</span>
            <span className="tasks-measure-sub">
              {task.metric_name}
              {task.first && <> · <span className="tasks-measure-first">First measurement</span></>}
            </span>
            {done && task.value_text && (
              <span className="tasks-measure-sub">
                Logged {task.value_text}{task.completed_date ? ` on ${formatTaskDate(task.completed_date)}` : ''}
              </span>
            )}
            {!done && canLog && (
              <button type="button" className="btn-secondary tasks-measure-log" onClick={onLog}>
                Log value
              </button>
            )}
          </div>
        </div>
        <div className="tasks-col-status">
          <span className={statusBadgeClass(task.status)}>{STATUS_LABELS[task.status]}</span>
        </div>
        <div className="tasks-col-priority" />
        <div className="tasks-col-due">
          <div className="tasks-due-date">{formatTaskDate(task.due_date)}</div>
          {due.text && <div className={`tasks-due-countdown ${DUE_TONE_CLASS[due.tone]}`}>{due.text}</div>}
        </div>
        <div className="tasks-col-created">
          <span className="tasks-created-date tasks-created-date--missing">—</span>
        </div>
        <div className="tasks-col-team">
          {task.owning_team_name || task.owner_name ? (
            <span className="task-owning-team-name">
              {task.owning_team_name ? 'Owning team: ' : 'Owner: '}
              {task.owning_team_name || task.owner_name}
            </span>
          ) : '—'}
        </div>
        <div className="tasks-col-open" aria-hidden="true">{OPEN_CHEVRON}</div>
      </div>
    </div>
  );
}

/** The row's last cell: says the row opens, for the eye only (the title is the way in for a keyboard). */
const OPEN_CHEVRON = (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
    <path d="M6 4l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/** The view switch's icons: columns for the board, rows for the list. */
const BOARD_ICON = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <rect x="1.5" y="2" width="3" height="10" rx="1" stroke="currentColor" strokeWidth="1.3" />
    <rect x="5.5" y="2" width="3" height="7" rx="1" stroke="currentColor" strokeWidth="1.3" />
    <rect x="9.5" y="2" width="3" height="8.5" rx="1" stroke="currentColor" strokeWidth="1.3" />
  </svg>
);
const LIST_ICON = (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
    <path d="M2 3.5h10M2 7h10M2 10.5h10" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
);

/** The chevron drawn inside a filter or bulk select, which the browser's own arrow is hidden for. */
const SELECT_ARROW = (className: string) => (
  <svg className={className} width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
    <path d="M2 4l4 4 4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const STATUS_FILTER_OPTIONS: { value: TaskListState['status']; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'not_started', label: 'Not started' },
  { value: 'in_progress', label: 'In progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'wont_do', label: "Won't do" },
];

const TYPE_FILTER_OPTIONS: { value: TaskListState['type']; label: string }[] = [
  { value: 'all', label: 'All types' },
  { value: 'feasibility', label: 'Feasibility' },
  { value: 'setup', label: 'Setup' },
  { value: 'collection', label: 'Collection' },
  { value: 'review', label: 'Review' },
  { value: 'documentation', label: 'Documentation' },
  { value: 'issue', label: 'Issue' },
  { value: MEASUREMENT_TYPE, label: 'Measurement' },
];

export const TasksPage: React.FC<TasksPageProps> = ({
  onNavigateToEvidence,
  organizationId,
  taskItem = null,
  onTaskItemChange,
}) => {
  /* -- What the list is showing lives in the URL ---------------------------
   *
   * Whose tasks, the filters, the sort and the search are read from the address
   * at mount and written back on every change, so a reload, a bookmark or a link
   * sent to a colleague opens the same list. It is `replace`, not `push`: Back
   * leaves the screen, it does not unpick the filters one click at a time.
   * --------------------------------------------------------------------- */
  const [list, setList] = useState<TaskListState>(() => readAppLocation(window.location.search).taskList);
  // The search box answers each keystroke; the address follows a moment later.
  const [searchInput, setSearchInput] = useState(list.search);
  const updateList = useCallback((patch: Partial<TaskListState>) => {
    setList(prev => ({ ...prev, ...patch }));
  }, []);

  useEffect(() => {
    if (searchInput === list.search) return;
    const timer = window.setTimeout(() => updateList({ search: searchInput }), 250);
    return () => window.clearTimeout(timer);
  }, [searchInput, list.search, updateList]);

  useEffect(() => {
    const current = window.location.search;
    // Only this screen's address is ours to write. While another screen is being opened the
    // URL already names it, and writing here would drag the task filters along.
    if (readAppLocation(current).tab !== 'tasks') return;
    const next = withTaskList(current, list);
    if (next !== current.replace(/^\?/, '')) replaceSearch(next);
  }, [list]);

  useEffect(() => {
    const onPopState = () => {
      const location = readAppLocation(window.location.search);
      if (location.tab !== 'tasks') return;
      setList(location.taskList);
      setSearchInput(location.taskList.search);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const mine = list.scope === 'mine';
  const statusFilter = list.status;
  const taskTypeFilter = list.type;
  const owningTeamFilter = list.team;
  const sortKey = list.sort;
  const sortDir = list.dir;
  const searchQuery = searchInput;

  const [tasks, setTasks] = useState<Task[]>([]);
  // This period's measurement tasks (phase 3 B2); empty when the call fails, as on an older server.
  const [measurements, setMeasurements] = useState<MeasurementTask[]>([]);
  const [logging, setLogging] = useState<MeasurementTask | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // A task made with "New task" is drawn in its group (or board column) even past the first
  // page, and scrolled to once it is there: "Task created" over a list that does not show the
  // task would leave the person hunting for it.
  const [createdId, setCreatedId] = useState<string | null>(null);
  const revealed = useRef<string | null>(null);

  // Write controls are a courtesy the API backs up: a viewer's PATCH answers 403 whatever is
  // drawn here. `resolved` keeps the "view only" line from flashing at an editor on every load.
  const { allowed: canEdit, resolved: roleResolved } = useOrgRoleState(organizationId, 'editor');

  // Column sort. null keeps the server's order (due date, soonest first)
  // until a header or the sort control is used, so the list reads as it always has.
  const handleSort = (key: SortKey) => {
    if (key === sortKey) {
      updateList({ dir: sortDir === 'asc' ? 'desc' : 'asc' });
    } else {
      // Newest-first is the useful default for a date column you just chose;
      // everything else reads naturally ascending.
      updateList({ sort: key, dir: key === 'created' ? 'desc' : 'asc' });
    }
  };

  useEffect(() => {
    loadTasks();
  }, [list.scope, list.status, list.type, organizationId]);

  // Guards against an out-of-order response after an org/filter switch: a
  // slower response for the previous org must not render under the new one.
  const loadSeq = useRef(0);

  /**
   * The measurement tasks the filters can show, never rejecting. "My Tasks" is
   * `assigned_to_me`; a measurement task is only ever not started or completed, so the
   * status filter asks for done ones (`include_done`) under All and Completed, keeps
   * Completed to the done ones, and asks for nothing under In progress or Won't do. A
   * failed call (an older server answers 404) shows no measurement row and says nothing.
   */
  const fetchMeasurements = async (): Promise<MeasurementTask[]> => {
    const typeShows = taskTypeFilter === 'all' || taskTypeFilter === MEASUREMENT_TYPE;
    const statusShows = statusFilter === 'all' || statusFilter === 'not_started' || statusFilter === 'completed';
    if (!organizationId || !typeShows || !statusShows) return [];
    try {
      const rows = await listMeasurementTasks(organizationId, {
        assignedToMe: mine,
        includeDone: statusFilter !== 'not_started',
      });
      return statusFilter === 'completed' ? rows.filter(r => r.status === 'completed') : rows;
    } catch {
      return [];
    }
  };

  /** After a value is logged: the measurement rows again, without the list's loading state. */
  const refreshMeasurements = async () => {
    const seq = loadSeq.current;
    const rows = await fetchMeasurements();
    if (seq === loadSeq.current) setMeasurements(rows);
  };

  /** `quiet` reloads behind the rows already on screen (after a save), without the loading state. */
  const loadTasks = async (quiet = false) => {
    const seq = ++loadSeq.current;
    const measured = fetchMeasurements();
    // Fail closed: without an org there is nothing this page may show.
    // (URLSearchParams would stringify undefined into "undefined" and the
    // backend would 422 the whole request.)
    if (!organizationId) {
      setTasks([]);
      setMeasurements([]);
      setLoading(false);
      return;
    }
    if (!quiet) setLoading(true);
    try {
      // Every filter is a query param (#788). "My Tasks" previously fetched
      // the whole organisation's tasks and applied NO user filter at all — it
      // showed everybody's work under a heading that said it was yours — and
      // the status dropdown was silently ignored on that view. `assigned_to_me`
      // is resolved from the caller's token server-side.
      const params = new URLSearchParams();
      // This page shows one organisation's tasks. Without this param the
      // endpoint returns every accessible org's tasks commingled, so a
      // consultant on several client orgs saw cross-org rows here.
      params.set('organization_id', organizationId);
      if (mine) params.set('assigned_to_me', 'true');
      if (statusFilter !== 'all') params.set('status_filter', statusFilter);
      if (taskTypeFilter !== 'all') params.set('task_type', taskTypeFilter);
      // No bare-/evidence-tasks arm: the un-scoped URL is exactly the
      // cross-org fetch this page must never make again. "Measurement" is
      // never sent as a type: it names no evidence task.
      const allTasks = taskTypeFilter === MEASUREMENT_TYPE
        ? []
        : await apiClient.get(`/evidence-tasks?${params.toString()}`);

      if (seq !== loadSeq.current) return;
      setTasks(allTasks);
      setLoadError(null);
    } catch (error) {
      console.error('Failed to load tasks:', error);
      // A failed fetch must not leave the previous org's tasks on screen, and an
      // empty list would read as "no tasks": say that the list did not load.
      if (seq === loadSeq.current) {
        setTasks([]);
        setLoadError(taskErrorMessage(error, 'The task list could not be loaded.'));
      }
    } finally {
      const rows = await measured;
      if (seq === loadSeq.current) {
        setMeasurements(rows);
        setLoading(false);
      }
    }
  };

  /* -- Owning team (#822 phase 4) ------------------------------------------
   *
   * Resolved once for the whole list, never per row: a task inherits its
   * evidence item's accountable team unless it names its own, and asking each
   * row would be the N+1 phase 3 already had to unpick.
   * --------------------------------------------------------------------- */
  const {
    ownershipFor,
    resolved: ownershipResolved,
    teams,
    error: ownershipError,
  } = useTaskTeamOwnership(organizationId, tasks);
  const { memberTypeOf } = useOrgMemberTypes(organizationId);

  /**
   * The tasks actually shown after team-ownership filter.
   *
   * ``null`` is a third state and it carries weight: the user has asked for
   * one team and we cannot yet say which tasks that team owns. It is NOT an
   * empty list — that would read as "this team has no work" — and it is
   * emphatically not the unfiltered list, which would present everybody's
   * work under a heading naming one team. Both are the same class of defect
   * as an assignment field no query consumes.
   */
  const teamFilteredTasks: Task[] | null = useMemo(() => {
    if (owningTeamFilter === 'all') return tasks;
    if (!ownershipResolved) return null;
    return tasks.filter(task => ownershipFor(task).team?.id === owningTeamFilter);
  }, [tasks, owningTeamFilter, ownershipResolved, ownershipFor]);

  /**
   * Apply client-side search on top of the team-filtered list, then the column sort. The
   * search reads what the row shows, the team name included, so "secops overdue" style
   * queries find rows by the words on them.
   */
  const visibleTasks: Task[] | null = useMemo(() => {
    if (teamFilteredTasks === null) return null;
    const teamNameOf: TeamNameOf = task => ownershipFor(task).team?.name ?? '';
    const searched = searchQuery.trim()
      ? teamFilteredTasks.filter(t => taskMatchesSearch(t, searchQuery, teamNameOf(t)))
      : teamFilteredTasks;
    if (!sortKey) return searched;
    return sortTasks(searched, sortKey, sortDir, teamNameOf);
  }, [teamFilteredTasks, searchQuery, sortKey, sortDir, ownershipFor]);

  /** The measurement rows after the team filter and the search. */
  const visibleMeasurements = useMemo(() => measurements.filter(m =>
    (owningTeamFilter === 'all' || m.owning_team_id === owningTeamFilter) && matchesMeasurementSearch(m, searchQuery),
  ), [measurements, owningTeamFilter, searchQuery]);

  /** What the list shows: the evidence tasks with the measurement rows merged by due date, or both sorted. */
  const visibleRows: ListRow[] | null = useMemo(() => {
    if (visibleTasks === null) return null;
    if (visibleMeasurements.length === 0) return visibleTasks;
    if (!sortKey) return mergeByDueDate(visibleTasks, visibleMeasurements);
    const teamNameOf: TeamNameOf = (task: ListRow) =>
      task.measurement ? (task.measurement.owning_team_name || task.measurement.owner_name || '') : ownershipFor(task).team?.name ?? '';
    return sortTasks([...visibleTasks, ...visibleMeasurements.map(measurementAsRow)], sortKey, sortDir, teamNameOf);
  }, [visibleTasks, visibleMeasurements, sortKey, sortDir, ownershipFor]);

  const closeLogging = useCallback(() => setLogging(null), []);

  // A task changed or removed on its own page: the row is patched at once so the pager and
  // the list agree, and the list is fetched again when the person comes back to it, because
  // a task whose status changed may no longer belong under the current filter.
  const listStale = useRef(false);

  /** Drop a task the detail page has just deleted, without a refetch. */
  const handleTaskDeleted = useCallback((taskId: string) => {
    listStale.current = true;
    setTasks(prev => prev.filter(t => t.id !== taskId));
  }, []);

  const handleTaskUpdated = useCallback((updated: TaskForDetail) => {
    listStale.current = true;
    setTasks(prev => prev.map(t => (t.id === updated.id ? { ...t, ...(updated as Partial<Task>) } : t)));
  }, []);

  useEffect(() => {
    if (taskItem || !listStale.current) return;
    listStale.current = false;
    void loadTasks(true);
  }, [taskItem]);

  /**
   * The tiles. `null` while a team filter cannot be answered, and while the list is being
   * fetched: a dash, not a zero and not the last view's numbers. Either would be a claim
   * about a list that is not on screen yet.
   */
  const stats = useMemo(() => (visibleRows && !loading ? countTasksByStatus(visibleRows) : null), [visibleRows, loading]);
  const statValue = (value: number | undefined) => (value === undefined ? '—' : value);

  const teamOptions = useMemo(() => {
    const options = [
      { value: 'all', label: 'All Teams' },
      ...teams
        .filter(team => team.is_active)
        .map(team => ({ value: team.id, label: team.name })),
    ];
    // A link can name a team that has since been archived: keep the choice visible
    // rather than showing a select that claims "All Teams" over a filtered list.
    if (owningTeamFilter !== 'all' && !options.some(o => o.value === owningTeamFilter)) {
      const known = teams.find(team => team.id === owningTeamFilter);
      options.push({ value: owningTeamFilter, label: known ? `${known.name} (archived)` : 'Unknown team' });
    }
    return options;
  }, [teams, owningTeamFilter]);

  /* -- Grouped list: how much of each group is shown ----------------------
   *
   * Each urgency group shows a page of rows and offers the rest ("Show 25 more",
   * "Show all"). Closed tasks are folded away unless they are all there is, as
   * under a Completed or Won't do filter. A new filter or search starts again
   * from the first page.
   * --------------------------------------------------------------------- */
  const [groupLimits, setGroupLimits] = useState<Partial<Record<UrgencyGroup, number>>>({});
  const [closedOpen, setClosedOpen] = useState<boolean | null>(null);
  useEffect(() => {
    setGroupLimits({});
    setClosedOpen(null);
  }, [list.scope, list.status, list.type, list.team, list.search, organizationId]);

  const groups = useMemo(() => (visibleRows ? groupByUrgency(visibleRows) : []), [visibleRows]);
  // The tasks as they read on screen: the list group after group, the board column after
  // column. The task page's pager counts and steps in this order, so Next from the last
  // overdue task is the first one due this week, and from a card the next card down.
  const listOrder = useMemo(() => {
    if (list.view !== 'board') return groups.flatMap(g => g.rows);
    const columns = groupByBoardColumn(visibleRows ?? []);
    return BOARD_COLUMNS.flatMap(status => columns[status]);
  }, [list.view, groups, visibleRows]);
  const pagerTasks = useMemo(() => listOrder.filter(row => !row.measurement), [listOrder]);

  // Once the task just made is drawn, bring it into view, once. The row or card is looked up in
  // the page: the list draws rows here and the board draws its cards itself.
  useEffect(() => {
    if (!createdId || revealed.current === createdId) return;
    const drawn = document.querySelector<HTMLElement>(`[data-task-id="${createdId}"], [data-card-id="${createdId}"]`);
    if (!drawn) return;
    revealed.current = createdId;
    drawn.scrollIntoView?.({ block: 'center' });
  }, [createdId, visibleRows, list.view]);
  const onlyClosed = groups.length > 0 && groups.every(g => g.group === 'closed' || g.rows.length === 0);
  const closedShown = closedOpen ?? onlyClosed;

  /* -- Saying what happened ------------------------------------------------
   *
   * A status changed in a row, on the board or in bulk is said aloud as well as
   * shown, through one polite live region for the page.
   * --------------------------------------------------------------------- */
  const [announcement, setAnnouncement] = useState('');
  const announce = useCallback((text: string) => {
    // Cleared first so the same words twice in a row are still read out.
    setAnnouncement('');
    window.setTimeout(() => setAnnouncement(text), 30);
  }, []);

  /* -- Changing a status from the list or the board ------------------------ */
  const [statusErrors, setStatusErrors] = useState<Record<string, string>>({});
  const [savingIds, setSavingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [wontDo, setWontDo] = useState<{ tasks: Task[]; bulk: boolean } | null>(null);
  const [wontDoBusy, setWontDoBusy] = useState(false);
  const [wontDoError, setWontDoError] = useState<string | null>(null);
  // "Complete anyway?" before tasks with checklist steps unticked are completed.
  const [openSteps, setOpenSteps] = useState<{ tasks: Task[]; bulk: boolean } | null>(null);
  const [openStepsBusy, setOpenStepsBusy] = useState(false);

  const setSaving = (id: string, saving: boolean) => setSavingIds(prev => {
    const next = new Set(prev);
    if (saving) next.add(id); else next.delete(id);
    return next;
  });

  /**
   * One task's status, shown changed at once and put back if the API refuses. The PATCH answer
   * does not carry the title or type, so only the fields it echoes are taken from it.
   */
  const applyStatus = async (
    task: Task,
    status: string,
    notes?: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    const before = { status: task.status, completion_notes: task.completion_notes, completed_date: task.completed_date };
    setSaving(task.id, true);
    setStatusErrors(prev => {
      if (!(task.id in prev)) return prev;
      const next = { ...prev };
      delete next[task.id];
      return next;
    });
    setTasks(prev => prev.map(t => (t.id === task.id
      ? { ...t, status, ...(notes !== undefined ? { completion_notes: notes } : {}) }
      : t)));
    try {
      const body: Record<string, unknown> = { status };
      if (notes !== undefined) body.completion_notes = notes;
      const saved = (await apiClient.patch(`/evidence-tasks/${task.id}`, body)) as Partial<Task> | undefined;
      if (saved && typeof saved === 'object') {
        setTasks(prev => prev.map(t => (t.id === task.id
          ? {
            ...t,
            ...(saved.status ? { status: saved.status } : {}),
            ...('completion_notes' in saved ? { completion_notes: saved.completion_notes ?? undefined } : {}),
            ...('completed_date' in saved ? { completed_date: saved.completed_date ?? undefined } : {}),
          }
          : t)));
      }
      listStale.current = true;
      return { ok: true };
    } catch (error) {
      console.error('Failed to change task status:', error);
      const message = taskErrorMessage(error, 'The status could not be changed.');
      setTasks(prev => prev.map(t => (t.id === task.id ? { ...t, ...before } : t)));
      setStatusErrors(prev => ({ ...prev, [task.id]: message }));
      return { ok: false, error: message };
    } finally {
      setSaving(task.id, false);
    }
  };

  /**
   * A status chosen in a row or dropped on the board. Won't do asks for its reason first;
   * completing a task with checklist steps unticked asks "complete anyway?" first. Either way
   * the task stays as it is until the answer, so a dragged card goes back to its column.
   */
  const requestStatus = async (task: Task, status: string): Promise<boolean> => {
    if (status === task.status) return false;
    if (status === 'wont_do') {
      setWontDoError(null);
      setWontDo({ tasks: [task], bulk: false });
      return false;
    }
    if (asksBeforeCompleting(task, status)) {
      setOpenSteps({ tasks: [task], bulk: false });
      return false;
    }
    return changeStatusNow(task, status);
  };

  const changeStatusNow = async (task: Task, status: string): Promise<boolean> => {
    const title = task.title || 'Untitled Task';
    const label = (STATUS_LABELS[status] ?? status).toLowerCase();
    const result = await applyStatus(task, status);
    if (result.ok) {
      toast.success(`Task marked ${label}`);
      announce(`${title} moved to ${label}.`);
      return true;
    }
    toast.error(result.error);
    announce(`${title} was not moved. ${result.error} It is back in ${(STATUS_LABELS[task.status] ?? task.status).toLowerCase()}.`);
    return false;
  };

  /* -- Selecting rows and changing them together --------------------------- */
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkFailures, setBulkFailures] = useState<{ id: string; title: string; error: string }[] | null>(null);

  // A row that leaves the list (a filter, a search, another organisation) leaves the selection.
  useEffect(() => {
    if (!visibleTasks) return;
    const shown = new Set(visibleTasks.map(t => t.id));
    setSelected(prev => {
      const kept = [...prev].filter(id => shown.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [visibleTasks]);

  const toggleSelected = (ids: string[], on: boolean) => setSelected(prev => {
    const next = new Set(prev);
    for (const id of ids) {
      if (on) next.add(id); else next.delete(id);
    }
    return next;
  });

  const selectedTasks = useMemo(() => tasks.filter(t => selected.has(t.id)), [tasks, selected]);

  /**
   * One PATCH per task (the API has no bulk call). The ones that changed are shown changed; the
   * ones that did not stay selected, and each is named with the API's reason.
   */
  const runBulkChange = async (targets: Task[], status: string, reason?: string) => {
    const label = STATUS_LABELS[status] ?? status;
    const changing = targets.filter(t => t.status !== status);
    if (changing.length === 0) {
      toast(`The selected tasks are already ${label.toLowerCase()}.`);
      return;
    }
    setBulkBusy(true);
    setBulkFailures(null);
    const body: Record<string, unknown> = { status };
    if (reason !== undefined) body.completion_notes = reason;
    const outcomes = await runBulk(changing, t => apiClient.patch(`/evidence-tasks/${t.id}`, body));
    const changed = new Set(outcomes.filter(o => o.ok).map(o => o.item.id));
    setTasks(prev => prev.map(t => (changed.has(t.id)
      ? { ...t, status, ...(reason !== undefined ? { completion_notes: reason } : {}) }
      : t)));
    const failed = outcomes
      .filter(o => !o.ok)
      .map(o => ({ id: o.item.id, title: o.item.title || 'Untitled Task', error: o.error ?? 'The task could not be changed.' }));
    setSelected(new Set(failed.map(f => f.id)));
    setBulkFailures(failed.length ? failed : null);
    if (changed.size > 0) listStale.current = true;
    const summary = bulkSummary(changed.size, failed.length, label);
    if (failed.length) toast.error(summary); else toast.success(summary);
    announce(summary);
    setBulkBusy(false);
  };

  /** The bulk bar's status: completing selected tasks with steps unticked asks once, first. */
  const requestBulkStatus = (targets: Task[], status: string) => {
    if (status === 'completed' && countTasksWithUncheckedSteps(targets) > 0) {
      setOpenSteps({ tasks: targets, bulk: true });
      return;
    }
    void runBulkChange(targets, status);
  };

  const confirmOpenSteps = async () => {
    if (!openSteps) return;
    setOpenStepsBusy(true);
    if (openSteps.bulk) await runBulkChange(openSteps.tasks, 'completed');
    else await changeStatusNow(openSteps.tasks[0], 'completed');
    setOpenStepsBusy(false);
    setOpenSteps(null);
  };

  const confirmWontDo = async (reason: string) => {
    if (!wontDo) return;
    if (wontDo.bulk) {
      setWontDoBusy(true);
      await runBulkChange(wontDo.tasks, 'wont_do', reason);
      setWontDoBusy(false);
      setWontDo(null);
      return;
    }
    const [task] = wontDo.tasks;
    setWontDoBusy(true);
    setWontDoError(null);
    const result = await applyStatus(task, 'wont_do', reason);
    setWontDoBusy(false);
    if (result.ok) {
      setWontDo(null);
      toast.success("Task marked won't do");
      announce(`${task.title || 'Untitled Task'} moved to won't do.`);
    } else {
      // The dialog stays open with the reason, so it is not typed twice.
      setWontDoError(result.error);
      announce(`${task.title || 'Untitled Task'} was not changed. ${result.error}`);
    }
  };

  // ── Detail page (shown when taskItem is set) ──────────────────────────────
  if (taskItem) {
    const rowIndex = listOrder.findIndex(row => row.id === taskItem);
    return (
      <TaskDetailPage
        organizationId={organizationId}
        taskId={taskItem}
        visibleTasks={pagerTasks}
        // The pager counts the rows of the list as it is shown, measurement rows included,
        // so "12 of 203" is the twelfth row of a list that says 203 tasks.
        listPosition={visibleRows ? { index: rowIndex, total: listOrder.length } : null}
        onTaskItemChange={onTaskItemChange ?? (() => {})}
        onNavigateToEvidence={onNavigateToEvidence}
        onTaskDeleted={handleTaskDeleted}
        onTaskUpdated={handleTaskUpdated}
      />
    );
  }

  /**
   * A sortable column header: click sorts, click again flips direction.
   * The rows are a list, not a grid, so sort state lives on the button
   * (aria-pressed + direction in the name) rather than on aria-sort.
   */
  const sortHeader = (key: SortKey, label: string, className: string) => {
    const active = sortKey === key;
    return (
      <div
        className={`${className} tasks-col-sortable${active ? ' tasks-col-sorted' : ''}`}
        data-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
      >
        <button
          type="button"
          className="tasks-sort-btn"
          onClick={() => handleSort(key)}
          aria-pressed={active}
          aria-label={`Sort by ${label.toLowerCase()}${active ? `, ${sortDir === 'asc' ? 'ascending' : 'descending'}` : ''}`}
        >
          {label}
          <span className="tasks-sort-indicator" aria-hidden="true">
            {active ? (sortDir === 'asc' ? '▲' : '▼') : '↕'}
          </span>
        </button>
      </div>
    );
  };

  /**
   * The same sort, as a control that is there at every width. The column headers
   * cover what has a column; type and evidence item sit under the title, and on a
   * narrow screen there are no headers at all. Within the list it orders each
   * urgency group; the groups themselves stay in their order.
   */
  const sortControl = (
    <div className="tasks-sort">
      <label className="tasks-sort-label" htmlFor="tasks-sort-select">Sort</label>
      <div className="tasks-sort-field">
        <select
          id="tasks-sort-select"
          className="tasks-sort-select"
          value={sortKey ?? ''}
          onChange={e => {
            const key = TASK_SORT_KEYS.find(k => k === e.target.value);
            if (!key) updateList({ sort: null, dir: 'asc' });
            else if (key !== sortKey) handleSort(key);
          }}
        >
          <option value="">Due date (default)</option>
          {SORT_ORDER.map(key => (
            <option key={key} value={key}>{SORT_LABELS[key]}</option>
          ))}
        </select>
        {sortKey && (
          <button
            type="button"
            className="tasks-sort-dir"
            onClick={() => updateList({ dir: sortDir === 'asc' ? 'desc' : 'asc' })}
            aria-label={`${sortDir === 'asc' ? 'Ascending' : 'Descending'} order. Switch to ${sortDir === 'asc' ? 'descending' : 'ascending'}.`}
            title={sortDir === 'asc' ? 'Ascending' : 'Descending'}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path
                d={sortDir === 'asc' ? 'M7 11V3M3.5 6.5L7 3l3.5 3.5' : 'M7 3v8M3.5 7.5L7 11l3.5-3.5'}
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </div>
    </div>
  );

  /** A filter drawn as "Label: value ▾", marked when it is narrowing the list. */
  const filterSelect = (
    id: string,
    label: string,
    value: string,
    options: { value: string; label: string }[],
    onChange: (value: string) => void,
    ariaLabel?: string,
  ) => (
    <div className={`tasks-filter${value !== 'all' ? ' tasks-filter--active' : ''}`}>
      <label className="tasks-filter-label" htmlFor={id}>{label}</label>
      <select
        id={id}
        className="tasks-filter-select"
        value={value}
        onChange={e => onChange(e.target.value)}
        aria-label={ariaLabel}
      >
        {options.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
      </select>
      {SELECT_ARROW('tasks-filter-arrow')}
    </div>
  );

  const countText = visibleRows !== null && !loading
    ? `${visibleRows.length} task${visibleRows.length !== 1 ? 's' : ''}`
    : null;
  const closedCount = groups.find(g => g.group === 'closed')?.rows.length ?? 0;

  /** Every evidence task a group shows on screen, for its "select all" box. */
  const selectableIn = (rows: ListRow[]) => (canEdit ? rows.filter(r => !r.measurement) : []);

  const renderTaskRow = (task: ListRow) => {
    if (task.measurement) {
      const m = task.measurement;
      return <MeasurementTaskRow key={task.id} task={m} canLog={canEdit} onLog={() => setLogging(m)} />;
    }
    const isClosed = isClosedStatus(task.status);
    const isOverdue = isTaskOverdue(task);
    const isSelected = selected.has(task.id);
    const due = dueText(getDaysUntilDue(task.due_date), isClosed);
    const ownership = ownershipFor(task);
    const assignee = personName(task.assigned_user);
    const title = task.title || 'Untitled Task';
    const error = statusErrors[task.id];

    return (
      <div
        key={task.id}
        className={`tasks-row${isOverdue ? ' tasks-row--overdue' : ''}${isSelected ? ' tasks-row--selected' : ''}`}
        role="listitem"
        data-task-id={task.id}
      >
        <div className="tasks-row-main" onClick={openRowFromClick}>
          <div className="tasks-col-select">
            {/* The whole cell is the box's target, so a near miss selects rather than opens */}
            {canEdit && (
              <label className="tasks-check-hit">
                <input
                  type="checkbox"
                  className="tasks-row-check"
                  checked={isSelected}
                  onChange={e => toggleSelected([task.id], e.target.checked)}
                  aria-label={`Select ${title}`}
                  disabled={bulkBusy}
                />
              </label>
            )}
          </div>

          {/* Title first; under it the evidence item, the type and whether there are notes */}
          <div className="tasks-col-task">
            <button
              className="tasks-row-title tasks-row-title-btn"
              onClick={() => onTaskItemChange?.(task.id)}
              type="button"
              aria-label={title}
              title={title}
            >
              <span className="tasks-row-title-text">{title}</span>
            </button>
            <div className="tasks-row-sub">
              {task.display_id && <span className="tasks-task-id">{task.display_id}</span>}
              <button
                className="tasks-evidence-link"
                onClick={() => onNavigateToEvidence(task.evidence_id)}
                type="button"
                aria-label={`Open evidence item ${task.evidence_id}`}
                title={`Open evidence item ${task.evidence_id}`}
              >
                {task.evidence_id}
              </button>
              <span className={typeClass(task.task_type)}>
                {TASK_TYPE_LABELS[task.task_type] || task.task_type}
              </span>
              <TaskChecklistMark task={task} />
              {task.completion_notes && (
                <span
                  className="tasks-notes-indicator"
                  title={task.completion_notes}
                  role="img"
                  aria-label="Has completion notes"
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path
                      d="M2.5 1.5h7v6.2L7.2 10.5H2.5v-9zM7 10.3V7.5h2.4M4.3 4h3.4M4.3 6h2"
                      stroke="currentColor"
                      strokeWidth="1"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  Notes
                </span>
              )}
            </div>
          </div>

          {/* Status: changed here by those who may; a plain badge for those who may not */}
          <div className="tasks-col-status">
            {canEdit ? (
              <TaskStatusSelect
                title={title}
                status={task.status}
                disabled={savingIds.has(task.id) || bulkBusy}
                onChange={status => void requestStatus(task, status)}
              />
            ) : (
              <span className={statusBadgeClass(task.status)}>
                {STATUS_LABELS[task.status] || task.status.replace('_', ' ')}
              </span>
            )}
          </div>

          <div className="tasks-col-priority">
            <span className={`tasks-priority-text ${priorityClass(task.priority)}`}>
              {PRIORITY_LABELS[task.priority] || task.priority}
            </span>
          </div>

          <div className="tasks-col-due">
            {task.due_date && (
              <>
                <div className="tasks-due-date">{formatTaskDate(task.due_date)}</div>
                {due.text && (
                  <div className={`tasks-due-countdown ${DUE_TONE_CLASS[due.tone]}`}>{due.text}</div>
                )}
              </>
            )}
          </div>

          <div className="tasks-col-created">
            {task.created_at ? (
              <div className="tasks-created-date" title={new Date(task.created_at).toLocaleString()}>
                {formatTaskMoment(task.created_at)}
              </div>
            ) : (
              <span className="tasks-created-date tasks-created-date--missing">—</span>
            )}
          </div>

          <div className="tasks-col-team">
            {/* The person doing it, when one is named, over the team that owns it */}
            {assignee && (
              <div className="task-assignee tasks-row-assignee">
                <span className="task-assignee-mark" aria-hidden="true">{initialsOf(assignee)}</span>
                <span className="tasks-sr-only">Assignee: </span>
                <span className="task-assignee-name" title={assignee}>{assignee}</span>
              </div>
            )}
            <TaskOwningTeamBadge
              ownership={ownership}
              memberType={memberTypeOf(ownership.team?.person_user_id)}
              resolved={ownershipResolved}
            />
          </div>

          <div className="tasks-col-open" aria-hidden="true">{OPEN_CHEVRON}</div>
        </div>

        {/* A refused change is said in the row it was made in, after the status went back */}
        {error && (
          <div className="tasks-row-error" role="alert">
            {error}
          </div>
        )}
      </div>
    );
  };

  const groupSection = ({ group, rows }: { group: UrgencyGroup; rows: ListRow[] }) => {
    if (rows.length === 0) return null;
    const collapsible = group === 'closed';
    const open = !collapsible || closedShown;
    const limit = groupLimits[group] ?? LIST_PAGE_SIZE;
    const page = pageOf(rows, limit, row => row.id === createdId);
    const headingId = `tasks-group-${group}`;
    const selectable = selectableIn(page.rows);
    const chosen = selectable.filter(r => selected.has(r.id)).length;
    return (
      <section
        key={group}
        className={`tasks-group tasks-group--${group}`}
        aria-labelledby={headingId}
        data-group={group}
      >
        <div className="tasks-group-head">
          <span className="tasks-group-check-cell">
            {selectable.length > 0 && open && (
              <label className="tasks-check-hit">
                <input
                  type="checkbox"
                  className="tasks-row-check"
                  checked={chosen > 0 && chosen === selectable.length}
                  ref={el => { if (el) el.indeterminate = chosen > 0 && chosen < selectable.length; }}
                  onChange={e => toggleSelected(selectable.map(r => r.id), e.target.checked)}
                  aria-label={`Select the ${selectable.length} shown in ${URGENCY_LABELS[group]}`}
                  disabled={bulkBusy}
                />
              </label>
            )}
          </span>
          <h2 className="tasks-group-title" id={headingId}>
            {collapsible ? (
              <button
                type="button"
                className="tasks-group-toggle"
                aria-expanded={open}
                onClick={() => setClosedOpen(!open)}
              >
                <svg className="tasks-group-toggle-icon" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M4 2.5L7.5 6 4 9.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {URGENCY_LABELS[group]}
              </button>
            ) : URGENCY_LABELS[group]}
          </h2>
          <span className="tasks-group-count">{rows.length}</span>
        </div>
        {open && (
          <>
            <div className="tasks-row-list" role="list" aria-labelledby={headingId}>
              {page.rows.map(renderTaskRow)}
            </div>
            {page.hidden > 0 && (
              <div className="tasks-group-more">
                <span className="tasks-group-more-text">
                  Showing {page.rows.length} of {rows.length}
                </span>
                <button
                  type="button"
                  className="tasks-group-more-btn"
                  onClick={() => setGroupLimits(prev => ({ ...prev, [group]: limit + LIST_PAGE_SIZE }))}
                >
                  Show {Math.min(LIST_PAGE_SIZE, page.hidden)} more
                </button>
                <button
                  type="button"
                  className="tasks-group-more-btn tasks-group-show-all"
                  onClick={() => setGroupLimits(prev => ({ ...prev, [group]: Infinity }))}
                >
                  Show all {rows.length}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    );
  };

  const onBoard = list.view === 'board';

  /** The board's team line: the name, null for none, undefined until ownership is known. */
  const boardTeamName = (row: ListRow): string | null | undefined => {
    if (row.measurement) return row.measurement.owning_team_name || row.measurement.owner_name || null;
    if (!ownershipResolved) return undefined;
    return ownershipFor(row).team?.name ?? null;
  };

  /** What stands in for the rows while there are none to show, the same in both views. */
  const listState = loading ? (
    <div className="tasks-loading">Loading tasks...</div>
  ) : visibleRows === null ? (
    /* A team filter is active and ownership has not been resolved. Neither the
       unfiltered list nor an empty one is honest here. Say what is true instead. */
    <div className="tasks-loading">Resolving team ownership…</div>
  ) : loadError ? (
    <></>
  ) : visibleRows.length === 0 ? (
    <div className="tasks-empty-state">
      <h3>No Tasks Found</h3>
      <p>
        {owningTeamFilter !== 'all'
          ? 'No tasks are owned by that team — directly or inherited from their evidence item.'
          : searchQuery.trim()
            ? 'No tasks match your search. Try different keywords.'
            : statusFilter !== 'all' || taskTypeFilter !== 'all'
              ? 'No tasks match these filters.'
              : mine
                ? 'Nothing is waiting on you. All Tasks shows the whole organisation.'
                : 'Tasks will appear here when evidence collection is scheduled'}
      </p>
    </div>
  ) : null;

  return (
    <div className="tasks-page tasks-ws">
      <header className="tasks-ws-head">
        <div className="tasks-ws-titlebar">
          <h1 className="tasks-ws-title">Task Management</h1>
          {/* Board or list, kept in the address with the filters */}
          <div className="tasks-view-switch" role="group" aria-label="View">
            {(['board', 'list'] as const).map(view => (
              <button
                key={view}
                type="button"
                className={`tasks-view-switch-btn${list.view === view ? ' tasks-view-switch-btn--active' : ''}`}
                aria-pressed={list.view === view}
                onClick={() => updateList({ view })}
              >
                {view === 'board' ? BOARD_ICON : LIST_ICON}
                {view === 'board' ? 'Board' : 'List'}
              </button>
            ))}
          </div>
          {/* Said once, where a viewer would look for the controls they do not have */}
          {roleResolved && !canEdit && (
            <p className="tasks-readonly-note">You have view-only access to tasks in this organisation.</p>
          )}
          <div className="tasks-ws-titlebar-end">
            <div className="tasks-search">
              <svg className="tasks-search-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
                <path d="M10.5 10.5L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
              <input
                type="search"
                className="tasks-search-input"
                value={searchQuery}
                onChange={e => setSearchInput(e.target.value)}
                placeholder="Search by title, team, status…"
                aria-label="Search by title, team, status…"
              />
            </div>
            {canEdit && (
              <button type="button" className="tasks-new-btn" onClick={() => setCreating(true)}>
                <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M6 1.5v9M1.5 6h9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
                New task
              </button>
            )}
          </div>
        </div>

        <div className="tasks-ws-filters" role="group" aria-label="Task filters">
          {/* Whose tasks */}
          <div className="task-view-toggle" role="group" aria-label="Whose tasks">
            <button
              onClick={() => updateList({ scope: 'mine' })}
              className={`task-view-btn${mine ? ' task-view-btn--active' : ''}`}
              type="button"
              aria-pressed={mine}
            >
              My Tasks
            </button>
            <button
              onClick={() => updateList({ scope: 'all' })}
              className={`task-view-btn${!mine ? ' task-view-btn--active' : ''}`}
              type="button"
              aria-pressed={!mine}
            >
              All Tasks
            </button>
          </div>

          {filterSelect('tasks-status-filter', 'Status', statusFilter, STATUS_FILTER_OPTIONS,
            value => updateList({ status: value as TaskListState['status'] }))}
          {filterSelect('tasks-type-filter', 'Type', taskTypeFilter, TYPE_FILTER_OPTIONS,
            value => updateList({ type: value as TaskListState['type'] }))}

          {/* Owning team (#822 phase 4). Includes tasks that INHERIT the team from their evidence
              item, which is most of them; the hint says so where the choice is made. */}
          <div className={`tasks-filter${owningTeamFilter !== 'all' ? ' tasks-filter--active' : ''}`}>
            <label className="tasks-filter-label" htmlFor="tasks-owning-team-filter">Team</label>
            <select
              id="tasks-owning-team-filter"
              className="tasks-filter-select"
              value={owningTeamFilter}
              onChange={e => updateList({ team: e.target.value })}
              aria-label="Filter tasks by owning team"
              aria-describedby="tasks-team-filter-hint"
            >
              {teamOptions.map(opt => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            {SELECT_ARROW('tasks-filter-arrow')}
          </div>
          <span className="task-team-filter-hint" id="tasks-team-filter-hint">
            Includes tasks inheriting the team from their evidence item.
          </span>

          <div className="tasks-ws-filters-end">
            {countText && (
              <span className="tasks-ws-count">
                {countText}
                {!onBoard && closedCount > 0 && !closedShown && !onlyClosed && (
                  <span className="tasks-ws-count-note"> · {closedCount} closed hidden</span>
                )}
              </span>
            )}
            {sortControl}
          </div>
        </div>
      </header>

      {/* Stats strip. The four status counts add up to the total; overdue is a
          subset of the open ones, so it stands apart from the sum. */}
      <div className="tasks-stats-strip" role="group" aria-label="Task counts for this list">
        <div className="tasks-stat-item" data-testid="task-stat-total">
          <span className="tasks-stat-value tasks-stat-total">{statValue(stats?.total)}</span>
          <span className="tasks-stat-label">TOTAL</span>
        </div>
        <div className="tasks-stat-item" data-testid="task-stat-not-started">
          <span className="tasks-stat-value tasks-stat-not-started">{statValue(stats?.not_started)}</span>
          <span className="tasks-stat-label">NOT STARTED</span>
        </div>
        <div className="tasks-stat-item" data-testid="task-stat-in-progress">
          <span className="tasks-stat-value tasks-stat-in-progress">{statValue(stats?.in_progress)}</span>
          <span className="tasks-stat-label">IN PROGRESS</span>
        </div>
        <div className="tasks-stat-item" data-testid="task-stat-completed">
          <span className="tasks-stat-value tasks-stat-completed">{statValue(stats?.completed)}</span>
          <span className="tasks-stat-label">COMPLETED</span>
        </div>
        <div className="tasks-stat-item" data-testid="task-stat-wont-do">
          <span className="tasks-stat-value tasks-stat-wont-do">{statValue(stats?.wont_do)}</span>
          <span className="tasks-stat-label">WON&rsquo;T DO</span>
        </div>
        <div className="tasks-stat-divider" aria-hidden="true" />
        <div className="tasks-stat-item" data-testid="task-stat-overdue">
          <span className="tasks-stat-value tasks-stat-overdue">{statValue(stats?.overdue)}</span>
          <span className="tasks-stat-label">OVERDUE</span>
        </div>
      </div>

      {/* The list did not load: said here, not left to look like an empty list */}
      {loadError && (
        <div className="error-banner tasks-load-error" role="alert">
          <span>{loadError}</span>
          <button type="button" className="btn-secondary" onClick={() => void loadTasks()}>Try again</button>
        </div>
      )}

      {ownershipError && owningTeamFilter !== 'all' && (
        <div className="error-banner tasks-load-error">
          <span>Could not read team ownership: {ownershipError}</span>
        </div>
      )}

      {!onBoard && canEdit && selected.size > 0 && (
        <TaskBulkBar
          count={selected.size}
          busy={bulkBusy}
          onSetStatus={status => requestBulkStatus(selectedTasks, status)}
          onWontDo={() => { setWontDoError(null); setWontDo({ tasks: selectedTasks, bulk: true }); }}
          onClear={() => { setSelected(new Set()); setBulkFailures(null); }}
        />
      )}

      {/* What a bulk change could not do, task by task, in the API's words */}
      {!onBoard && bulkFailures && (
        <div className="tasks-bulk-failures" role="alert">
          <div className="tasks-bulk-failures-head">
            <strong>
              {bulkFailures.length === 1 ? '1 task was not changed' : `${bulkFailures.length} tasks were not changed`}
            </strong>
            <span> and {bulkFailures.length === 1 ? 'is' : 'are'} still selected.</span>
            <button
              type="button"
              className="tasks-bulk-failures-close"
              onClick={() => setBulkFailures(null)}
              aria-label="Dismiss"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                <path d="M3.5 3.5l7 7M10.5 3.5l-7 7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <ul className="tasks-bulk-failures-list">
            {bulkFailures.map(f => (
              <li key={f.id}><span className="tasks-bulk-failures-title">{f.title}</span>: {f.error}</li>
            ))}
          </ul>
        </div>
      )}

      {onBoard ? (
        listState ? (
          // A failed load is said in the banner above; nothing stands in for the board.
          loadError && !loading ? null : <div className="tasks-board-frame">{listState}</div>
        ) : (
          <TaskBoard
            // A new filter, search or organisation starts the board again from its first page.
            key={`${list.scope}|${list.status}|${list.type}|${list.team}|${list.search}|${organizationId}`}
            rows={visibleRows ?? []}
            canEdit={canEdit}
            savingIds={savingIds}
            errors={statusErrors}
            modalOpen={wontDo !== null || openSteps !== null || logging !== null || creating}
            onOpen={task => onTaskItemChange?.(task.id)}
            onMove={requestStatus}
            onOpenEvidence={onNavigateToEvidence}
            onLog={setLogging}
            teamNameOf={boardTeamName}
            createdId={createdId}
          />
        )
      ) : (
        <div className={`tasks-list-frame${canEdit ? ' tasks-list-frame--selectable' : ''}`}>
          {/* Column header row. Type and evidence item sit under the title and sort from the control above. */}
          <div className="tasks-col-header">
            <div className="tasks-col-select" aria-hidden="true" />
            {sortHeader('title', 'TASK', 'tasks-col-task')}
            {sortHeader('status', 'STATUS', 'tasks-col-status')}
            {sortHeader('priority', 'PRIORITY', 'tasks-col-priority')}
            {sortHeader('due', 'DUE', 'tasks-col-due')}
            {sortHeader('created', 'CREATED', 'tasks-col-created')}
            {sortHeader('team', 'TEAM', 'tasks-col-team')}
            <div className="tasks-col-open" aria-hidden="true" />
          </div>

          <div className="tasks-list-body">
            {listState ?? groups.map(groupSection)}
          </div>
        </div>
      )}

      {/* Status changes made here are said aloud as well as shown */}
      <div className="tasks-sr-only" aria-live="polite" aria-atomic="true">{announcement}</div>

      {wontDo && (
        <WontDoDialog
          subject={wontDo.bulk
            ? `${wontDo.tasks.length} ${wontDo.tasks.length === 1 ? 'task' : 'tasks'}`
            : (wontDo.tasks[0].title || 'Untitled Task')}
          plural={wontDo.bulk && wontDo.tasks.length > 1}
          initialReason={wontDo.bulk ? '' : (wontDo.tasks[0].completion_notes ?? '')}
          busy={wontDoBusy}
          error={wontDoError}
          onConfirm={reason => void confirmWontDo(reason)}
          onCancel={() => { if (!wontDoBusy) setWontDo(null); }}
        />
      )}
      {openSteps && (() => {
        // The bulk bar leaves already-completed tasks alone, so they are not counted here either.
        const changing = openSteps.tasks.filter(t => t.status !== 'completed');
        return (
          <CompleteWithOpenStepsDialog
            subject={openSteps.bulk
              ? `${changing.length} ${changing.length === 1 ? 'task' : 'tasks'}`
              : (openSteps.tasks[0].title || 'Untitled Task')}
            count={openSteps.bulk
              ? countTasksWithUncheckedSteps(changing)
              : uncheckedSteps(openSteps.tasks[0])}
            bulk={openSteps.bulk}
            busy={openStepsBusy}
            onConfirm={() => void confirmOpenSteps()}
            onCancel={() => { if (!openStepsBusy) setOpenSteps(null); }}
          />
        );
      })()}
      {logging && (
        <MeasurementLogValue
          organizationId={organizationId}
          task={logging}
          onClose={closeLogging}
          onLogged={() => void refreshMeasurements()}
        />
      )}
      {creating && (
        <TaskCreationModal
          organizationId={organizationId}
          onClose={() => setCreating(false)}
          onTaskCreated={made => {
            if (made) setCreatedId(made.id);
            void loadTasks(true);
          }}
        />
      )}
    </div>
  );
};

export default TasksPage;
