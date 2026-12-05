// SPDX-License-Identifier: AGPL-3.0-only
import React, { useId, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { apiClient } from '../data/apiClient';
import { TASK_TITLE_MAX, taskErrorMessage } from '../data/taskModel';
import TaskOwningTeamField from './TaskOwningTeamField';
import MarkdownField from './MarkdownField';
import { useModalDismiss } from '../hooks/useModalDismiss';

interface TaskEditModalProps {
  task: any;
  organizationId: string;
  onClose: () => void;
  onTaskUpdated: () => void;
}

const TASK_TYPES = [
  { value: 'feasibility', label: 'Feasibility Check' },
  { value: 'setup', label: 'Setup/Configuration' },
  { value: 'collection', label: 'Collection' },
  { value: 'review', label: 'Review/Validation' },
  { value: 'documentation', label: 'Documentation' },
  { value: 'issue', label: 'Exception/Issue' }
];

const PRIORITIES = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'critical', label: 'Critical' }
];

const STATUSES = [
  { value: 'not_started', label: 'Not Started' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'completed', label: 'Completed' },
  { value: 'wont_do', label: "Won't Do" }
];

/** The title counter appears this close to the limit, not before: most titles never get near it. */
const TITLE_COUNTER_FROM = 200;
const TITLE_LIMIT_MESSAGE = `Titles can be up to ${TASK_TITLE_MAX} characters.`;

type FieldErrors = Partial<Record<'title' | 'dueDate', string>>;

export const TaskEditModal: React.FC<TaskEditModalProps> = ({
  task,
  organizationId,
  onClose,
  onTaskUpdated
}) => {
  useModalDismiss(true, onClose);

  const uid = useId();
  const id = (name: string) => `edit-task${uid}${name}`;

  const [taskType, setTaskType] = useState(task.task_type || 'collection');
  const [title, setTitle] = useState(task.title || '');
  const [description, setDescription] = useState(task.description || '');
  const [priority, setPriority] = useState(task.priority || 'medium');
  const [status, setStatus] = useState(task.status || 'not_started');
  const [dueDate, setDueDate] = useState(task.due_date || '');
  // Tri-state, and the empty string is NOT one of its values: null means
  // inherit from the evidence item and a team id means override (#822 §6).
  // Normalising an absent key to null rather than to '' matters — a server
  // that has not shipped the column yet must read as inheriting, which is the
  // truth, and not as an override onto a team called ''.
  const [owningTeamId, setOwningTeamId] = useState<string | null>(
    task.owning_team_id ?? null
  );

  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // State alone cannot stop a second submit that lands before React re-renders: a ref can.
  const submitting = useRef(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const dueDateRef = useRef<HTMLInputElement>(null);

  const clearError = (field: keyof FieldErrors) =>
    setErrors(prev => (prev[field] ? { ...prev, [field]: undefined } : prev));

  const validate = (): FieldErrors => {
    const found: FieldErrors = {};
    const trimmed = title.trim();
    // Checked here as well as by `maxLength`, which a scripted value walks straight past.
    if (!trimmed) found.title = 'Enter a title.';
    else if (trimmed.length > TASK_TITLE_MAX) found.title = TITLE_LIMIT_MESSAGE;
    if (!dueDate) found.dueDate = 'Choose a due date.';
    return found;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting.current) return;

    const found = validate();
    setErrors(found);
    if (found.title) {
      titleRef.current?.focus();
      return;
    }
    if (found.dueDate) {
      dueDateRef.current?.focus();
      return;
    }

    submitting.current = true;
    setLoading(true);
    setSubmitError(null);
    let saved = false;
    try {
      await apiClient.patch(`/evidence-tasks/${task.id}`, {
        task_type: taskType,
        title: title.trim(),
        description: description.trim() || null,
        priority: priority,
        status: status,
        due_date: dueDate,
        // `assigned_user_id` is deliberately NOT sent, and its absence is the
        // point. This modal used to re-send the stored value on every save; now
        // that the API refuses a non-null assignee, re-sending one would 422 an
        // edit to an unrelated field on any task carrying a pre-cutover
        // assignee. Omitting the key leaves that value untouched, which is what
        // a title edit should do to it. Clearing one is a deliberate act with
        // its own path, not a side effect of saving this form.
        // Always sent, including as null. Null is a value here, not an
        // omission: returning an overriding task to inheriting is a thing a
        // user must be able to do, so the field cannot be one the client only
        // sends when it is set.
        owning_team_id: owningTeamId
      });
      saved = true;
    } catch (error) {
      // Shown in the form, which stays open with the edit intact.
      setSubmitError(taskErrorMessage(error, 'The task could not be saved.'));
    } finally {
      submitting.current = false;
      setLoading(false);
    }

    // Outside the try: the edit is stored, so nothing after this point may
    // report "could not be saved".
    if (!saved) return;
    toast.success('Task updated');
    onTaskUpdated();
    onClose();
  };

  const headingId = id('heading');
  const taskTypeId = id('type');
  const titleId = id('title');
  const titleMessageId = id('title-message');
  const titleCounterId = id('title-counter');
  const statusId = id('status');
  const priorityId = id('priority');
  const dueDateId = id('due-date');
  const dueDateMessageId = id('due-date-message');

  const showTitleCounter = title.length >= TITLE_COUNTER_FROM;
  const titleAtLimit = title.length >= TASK_TITLE_MAX;
  const titleDescribedBy = [
    errors.title || titleAtLimit ? titleMessageId : null,
    showTitleCounter ? titleCounterId : null
  ].filter(Boolean).join(' ') || undefined;

  return (
    <div className="task-modal-overlay" onClick={onClose}>
      <div
        className="task-modal-content"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
      >
        <h2 id={headingId} className="task-modal-title">Edit Task</h2>

        {/* Our own messages, next to each field, rather than the browser's bubbles. */}
        <form onSubmit={handleSubmit} noValidate>
          {/* Task Type */}
          <div className="task-modal-form-group">
            <label className="task-modal-label" htmlFor={taskTypeId}>Task Type</label>
            <select
              id={taskTypeId}
              value={taskType}
              onChange={(e) => setTaskType(e.target.value)}
              className="task-modal-select"
            >
              {TASK_TYPES.map((type) => (
                <option key={type.value} value={type.value}>
                  {type.label}
                </option>
              ))}
            </select>
          </div>

          {/* Title */}
          <div className="task-modal-form-group">
            <label className="task-modal-label" htmlFor={titleId}>
              Title <span className="task-modal-required">*</span>
            </label>
            <input
              ref={titleRef}
              id={titleId}
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                clearError('title');
              }}
              required
              maxLength={TASK_TITLE_MAX}
              aria-invalid={errors.title ? true : undefined}
              aria-describedby={titleDescribedBy}
              className="task-modal-input"
            />
            {(errors.title || titleAtLimit || showTitleCounter) && (
              <div className="task-modal-field-meta">
                {errors.title ? (
                  <p id={titleMessageId} role="alert" className="task-modal-field-error">
                    {errors.title}
                  </p>
                ) : titleAtLimit ? (
                  <p id={titleMessageId} role="status" className="task-modal-field-hint">
                    {TITLE_LIMIT_MESSAGE}
                  </p>
                ) : null}
                {showTitleCounter && (
                  <span
                    id={titleCounterId}
                    className={`task-modal-counter${titleAtLimit ? ' is-at-limit' : ''}`}
                  >
                    {title.length}/{TASK_TITLE_MAX}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Description */}
          <div className="task-modal-form-group">
            <label className="task-modal-label">Description</label>
            <MarkdownField
              value={description}
              onChange={setDescription}
              placeholder="Detailed instructions or context..."
              rows={4}
              className="task-modal-textarea"
              aria-label="Description"
            />
          </div>

          {/* Three Column Row: Status, Priority, Due Date */}
          <div className="task-modal-grid">
            {/* Status */}
            <div className="task-modal-form-group">
              <label className="task-modal-label" htmlFor={statusId}>Status</label>
              <select
                id={statusId}
                value={status}
                onChange={(e) => setStatus(e.target.value)}
                className="task-modal-select"
              >
                {STATUSES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Priority */}
            <div className="task-modal-form-group">
              <label className="task-modal-label" htmlFor={priorityId}>Priority</label>
              <select
                id={priorityId}
                value={priority}
                onChange={(e) => setPriority(e.target.value)}
                className="task-modal-select"
              >
                {PRIORITIES.map((p) => (
                  <option key={p.value} value={p.value}>
                    {p.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Due Date */}
            <div className="task-modal-form-group">
              <label className="task-modal-label" htmlFor={dueDateId}>Due Date</label>
              <input
                ref={dueDateRef}
                id={dueDateId}
                type="date"
                value={dueDate}
                onChange={(e) => {
                  setDueDate(e.target.value);
                  clearError('dueDate');
                }}
                required
                aria-invalid={errors.dueDate ? true : undefined}
                aria-describedby={errors.dueDate ? dueDateMessageId : undefined}
                className="task-modal-input"
              />
              {errors.dueDate && (
                <p id={dueDateMessageId} role="alert" className="task-modal-field-error">
                  {errors.dueDate}
                </p>
              )}
            </div>
          </div>

          {/* Owning team — inherit from the evidence item, or override it */}
          {task.evidence_tracking_id && (
            <div className="task-modal-form-group">
              <TaskOwningTeamField
                organizationId={organizationId}
                evidenceTrackingId={String(task.evidence_tracking_id)}
                value={owningTeamId}
                onChange={setOwningTeamId}
                disabled={loading}
                idPrefix={`task-${task.id}`}
              />
            </div>
          )}

          {submitError && (
            <div className="task-modal-error" role="alert">
              {submitError}
            </div>
          )}

          {/* Action Buttons */}
          <div className="task-modal-actions">
            <button
              type="button"
              onClick={onClose}
              disabled={loading}
              className="task-modal-btn task-modal-btn-cancel"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="task-modal-btn task-modal-btn-submit"
            >
              {loading ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
