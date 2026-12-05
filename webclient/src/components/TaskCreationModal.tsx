// SPDX-License-Identifier: AGPL-3.0-only
import React, { useEffect, useId, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { apiClient } from '../data/apiClient';
import { TASK_TITLE_MAX, taskErrorMessage } from '../data/taskModel';
import TaskOwningTeamField from './TaskOwningTeamField';
import TaskAssigneeField from './tasks/TaskAssigneeField';
import MarkdownField from './MarkdownField';
import EvidenceItemPicker, { type PickedEvidence } from './tasks/EvidenceItemPicker';
import { useModalDismiss } from '../hooks/useModalDismiss';

interface TaskCreationModalProps {
  /**
   * The tracking row of the evidence item the task is for. Opened from an
   * evidence item it is known and fixed; opened from Task Management's
   * "New task" it is absent, and the form's first field asks for it.
   */
  evidenceTrackingId?: string;
  evidenceId?: string;
  organizationId: string;
  onClose: () => void;
  /** Called with the task the API made, so the list can keep it in sight. */
  onTaskCreated: (task?: { id: string }) => void;
}

const TASK_TYPES = [
  { value: 'feasibility', label: 'Feasibility Check', description: 'Confirm evidence can be collected' },
  { value: 'setup', label: 'Setup/Configuration', description: 'Prepare collection mechanism' },
  { value: 'collection', label: 'Collection', description: 'Gather the evidence' },
  { value: 'review', label: 'Review/Validation', description: 'Verify evidence quality' },
  { value: 'documentation', label: 'Documentation', description: 'Update procedures/notes' },
  { value: 'issue', label: 'Exception/Issue', description: 'Handle problems' }
];

const PRIORITIES = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'critical', label: 'Critical' }
];

/** The title counter appears this close to the limit, not before: most titles never get near it. */
const TITLE_COUNTER_FROM = 200;
const TITLE_LIMIT_MESSAGE = `Titles can be up to ${TASK_TITLE_MAX} characters.`;

type FieldErrors = Partial<Record<'evidence' | 'title' | 'dueDate', string>>;

export const TaskCreationModal: React.FC<TaskCreationModalProps> = ({
  evidenceTrackingId,
  evidenceId,
  organizationId,
  onClose,
  onTaskCreated
}) => {
  useModalDismiss(true, onClose);

  const uid = useId();
  const id = (name: string) => `new-task${uid}${name}`;
  const pickerPrefix = id('picker');

  const fixedEvidence = Boolean(evidenceTrackingId);
  const [picked, setPicked] = useState<PickedEvidence | null>(null);
  const trackingId = evidenceTrackingId || picked?.trackingId || '';
  const shownEvidenceId = fixedEvidence ? evidenceId ?? '' : picked?.evidenceId ?? '';

  const [taskType, setTaskType] = useState('collection');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState('medium');
  const [dueDate, setDueDate] = useState('');
  // Null, not '': a new task inherits its evidence item's accountable team
  // unless the operator deliberately splits it off (#822 §6). Creating tasks
  // that all override onto whatever the picker happened to default to is the
  // failure this default exists to avoid.
  const [owningTeamId, setOwningTeamId] = useState<string | null>(null);
  // Nobody, unless the person making the task names who will do it. The team stays the owner.
  const [assigneeId, setAssigneeId] = useState<string | null>(null);

  const [errors, setErrors] = useState<FieldErrors>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  // State alone cannot stop a second submit that lands before React re-renders
  // (Enter pressed twice, a double-click on a slow machine): a ref can.
  const submitting = useRef(false);
  // The last title this form wrote itself. A title still equal to it is the
  // form's to update; anything else the person typed, and is left alone.
  const autoTitle = useRef('');
  const titleRef = useRef<HTMLInputElement>(null);
  const dueDateRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Set default due date to 30 days from now
    const defaultDate = new Date();
    defaultDate.setDate(defaultDate.getDate() + 30);
    setDueDate(defaultDate.toISOString().split('T')[0]);
  }, []);

  useEffect(() => {
    const selectedType = TASK_TYPES.find(t => t.value === taskType);
    if (!selectedType) return;
    const next = shownEvidenceId ? `${selectedType.label}: ${shownEvidenceId}` : selectedType.label;
    if (!title || title === autoTitle.current) {
      autoTitle.current = next;
      setTitle(next);
    }
    // Runs when the type or the evidence item changes, reading the title as it is then.
  }, [taskType, shownEvidenceId]);

  const clearError = (field: keyof FieldErrors) =>
    setErrors(prev => (prev[field] ? { ...prev, [field]: undefined } : prev));

  const validate = (): FieldErrors => {
    const found: FieldErrors = {};
    if (!trackingId) found.evidence = 'Choose the evidence item this task is for.';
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
    if (found.evidence) {
      document.getElementById(`${pickerPrefix}-evidence-search`)?.focus();
      return;
    }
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
    let created = false;
    let made: { id: string } | undefined;
    try {
      made = await apiClient.post<{ id: string }>('/evidence-tasks', {
        evidence_tracking_id: trackingId,
        task_type: taskType,
        title: title.trim(),
        description: description.trim() || null,
        priority: priority,
        due_date: dueDate,
        status: 'not_started',
        // The owning team -- or null, meaning inherit the evidence item's
        // accountable team -- is who owns the task. The assignee is the person
        // doing it, and is sent only when one was named: the key is left out
        // otherwise, so an older API that has no such field is not handed one.
        ...(assigneeId ? { assigned_user_id: assigneeId } : {}),
        owning_team_id: owningTeamId,
        dependencies: [],
        attachments: []
      });
      created = true;
    } catch (error) {
      // Shown in the form, which stays open with everything the person typed.
      setSubmitError(taskErrorMessage(error, 'The task could not be created.'));
    } finally {
      submitting.current = false;
      setLoading(false);
    }

    // Outside the try: the task exists now, so nothing after this point may
    // report "could not be created" and invite a second, duplicate task.
    if (!created) return;
    toast.success('Task created');
    onTaskCreated(made?.id ? made : undefined);
    onClose();
  };

  const headingId = id('heading');
  const titleId = id('title');
  const titleMessageId = id('title-message');
  const titleCounterId = id('title-counter');
  const priorityId = id('priority');
  const dueDateId = id('due-date');
  const dueDateMessageId = id('due-date-message');
  const evidenceMessageId = id('evidence-message');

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
        <div className="task-modal-header">
          <h2 id={headingId} className="task-modal-title">Create New Task</h2>
          {fixedEvidence && (
            <p className="task-modal-subtitle">
              Evidence: <strong>{evidenceId}</strong>
            </p>
          )}
        </div>

        {/* Our own messages, next to each field, rather than the browser's bubbles. */}
        <form onSubmit={handleSubmit} noValidate>
          {/* Evidence item — only asked for when the form was not opened from one */}
          {!fixedEvidence && (
            <div className="task-modal-form-group">
              <EvidenceItemPicker
                organizationId={organizationId}
                value={picked}
                onChange={(next) => {
                  // A team override was a decision about the item it was made
                  // for. On a different item the task goes back to inheriting.
                  if (next?.trackingId !== picked?.trackingId) setOwningTeamId(null);
                  setPicked(next);
                  if (next) clearError('evidence');
                }}
                disabled={loading}
                idPrefix={pickerPrefix}
                invalid={Boolean(errors.evidence)}
                describedBy={errors.evidence ? evidenceMessageId : undefined}
              />
              {errors.evidence && (
                <p id={evidenceMessageId} role="alert" className="task-modal-field-error">
                  {errors.evidence}
                </p>
              )}
            </div>
          )}

          {/* Task Type */}
          <div className="task-modal-form-group">
            <span className="task-modal-label" id="task-modal-type-label">
              Task Type <span className="task-modal-required">*</span>
            </span>
            <div className="task-modal-type-grid" role="group" aria-labelledby="task-modal-type-label">
              {TASK_TYPES.map((type) => (
                <button
                  type="button"
                  key={type.value}
                  onClick={() => setTaskType(type.value)}
                  aria-pressed={taskType === type.value}
                  className={`task-modal-type-card ${taskType === type.value ? 'selected' : ''}`}
                >
                  <span className="task-modal-type-card-label">{type.label}</span>
                  <span className="task-modal-type-card-desc">{type.description}</span>
                </button>
              ))}
            </div>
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
              placeholder="e.g., Confirm AWS CloudTrail Access"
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
              placeholder="Detailed instructions or context for this task..."
              rows={4}
              className="task-modal-textarea"
              aria-label="Description"
            />
          </div>

          {/* Priority and Due Date Row */}
          <div className="task-modal-grid-2">
            {/* Priority */}
            <div className="task-modal-form-group">
              <label className="task-modal-label" htmlFor={priorityId}>
                Priority <span className="task-modal-required">*</span>
              </label>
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
              <label className="task-modal-label" htmlFor={dueDateId}>
                Due Date <span className="task-modal-required">*</span>
              </label>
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
          <div className="task-modal-form-group">
            {trackingId ? (
              <TaskOwningTeamField
                organizationId={organizationId}
                evidenceTrackingId={trackingId}
                value={owningTeamId}
                onChange={setOwningTeamId}
                disabled={loading}
                idPrefix="new-task"
              />
            ) : (
              // The field resolves what the task inherits from its evidence
              // item, so it has nothing to say until there is one.
              <>
                <span className="task-modal-label">Owning team</span>
                <p className="task-modal-pick-hint">Pick an evidence item to choose the owning team.</p>
              </>
            )}
          </div>

          {/* Assignee — the person doing it; optional, the team has it otherwise */}
          <div className="task-modal-form-group">
            <label className="task-modal-label" htmlFor="new-task-assignee">Assignee</label>
            <TaskAssigneeField
              id="new-task-assignee"
              className="task-modal-select"
              organizationId={organizationId}
              value={assigneeId}
              onChange={setAssigneeId}
              disabled={loading}
            />
            <p className="task-assignee-note">Optional. Left unassigned, the task is with its owning team.</p>
          </div>

          {/* Task Type Help Text */}
          <div className="task-modal-help">
            <strong>Task Type Guide:</strong>
            <ul>
              <li><strong>Feasibility:</strong> Confirm evidence can be collected</li>
              <li><strong>Setup:</strong> Configure automated collection</li>
              <li><strong>Collection:</strong> Actually gather the evidence (auto-generated)</li>
              <li><strong>Review:</strong> Validate collected evidence</li>
              <li><strong>Documentation:</strong> Update processes/notes</li>
              <li><strong>Issue:</strong> Resolve collection problems</li>
            </ul>
          </div>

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
              {loading ? 'Creating…' : 'Create Task'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
