import { STUDYFLOW_LIMITS, type Task, type TaskFormValues } from '../types/studyflow.ts';

interface ValidateResponse<T> {
  valid: boolean;
  sanitized?: T;
  errors?: Record<string, string>;
  error?: string;
}

function isValidCalendarDate(dateStr: string): boolean {
  if (dateStr === '') return true;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [yearStr, monthStr, dayStr] = dateStr.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function isValidTime24(timeStr: string): boolean {
  if (timeStr === '') return true;
  if (!/^\d{2}:\d{2}$/.test(timeStr)) return false;
  const [hStr, mStr] = timeStr.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

export function validateAndSanitizeTaskLocally(values: TaskFormValues): TaskFormValues {
  const title = typeof values.title === 'string' ? values.title.trim() : '';
  if (!title) {
    throw new Error('Task title is required.');
  }
  if (title.length > STUDYFLOW_LIMITS.TITLE_MAX) {
    throw new Error(`Task title must be ${STUDYFLOW_LIMITS.TITLE_MAX} characters or fewer.`);
  }

  const description = typeof values.description === 'string' ? values.description.trim() : '';
  if (description.length > STUDYFLOW_LIMITS.DESCRIPTION_MAX) {
    throw new Error(
      `Description must be ${STUDYFLOW_LIMITS.DESCRIPTION_MAX} characters or fewer.`,
    );
  }

  const category = STUDYFLOW_LIMITS.CATEGORIES.includes(values.category)
    ? values.category
    : 'Academic';

  const dueDate = typeof values.dueDate === 'string' ? values.dueDate.trim() : '';
  if (!isValidCalendarDate(dueDate)) {
    throw new Error('Please enter a valid due date.');
  }

  const rawTime = typeof values.dueTime === 'string' ? values.dueTime.trim() : '';
  const dueTime = /^\d{2}:\d{2}:\d{2}$/.test(rawTime) ? rawTime.slice(0, 5) : rawTime;
  if (!isValidTime24(dueTime)) {
    throw new Error('Please enter a valid 24-hour time (HH:MM).');
  }

  if (!STUDYFLOW_LIMITS.PRIORITIES.includes(values.priority)) {
    throw new Error('Priority must be Low, Medium, or High.');
  }

  const status = STUDYFLOW_LIMITS.TASK_STATUSES.includes(values.status)
    ? values.status
    : 'Pending';

  const completedAt =
    status === 'Completed'
      ? typeof values.completedAt === 'string' && values.completedAt
        ? values.completedAt.slice(0, 32)
        : new Date().toISOString()
      : '';

  return {
    title,
    description,
    category,
    dueDate,
    dueTime,
    priority: values.priority,
    status,
    completedAt,
  };
}

function escapeCsvCell(value: unknown): string {
  const str = typeof value === 'string' ? value : String(value ?? '');
  const trimmed = str.replace(/\r?\n/g, ' ');
  const neutralized = /^[=+\-@\t\r]/.test(trimmed) ? `'${trimmed}` : trimmed;
  if (/[",]/.test(neutralized)) {
    return `"${neutralized.replace(/"/g, '""')}"`;
  }
  return neutralized;
}

function buildCsvContent(tasks: Task[]): string {
  const header = [
    'Title',
    'Category',
    'Description',
    'Due Date',
    'Due Time',
    'Priority',
    'Status',
    'Created At',
  ].join(',');
  const rows: string[] = [header];
  for (const task of tasks) {
    rows.push(
      [
        escapeCsvCell(task.title),
        escapeCsvCell(task.category || 'Academic'),
        escapeCsvCell(task.description),
        escapeCsvCell(task.dueDate || 'No due date'),
        escapeCsvCell(task.dueTime || ''),
        escapeCsvCell(task.priority),
        escapeCsvCell(task.status),
        escapeCsvCell(task.createdAt ? task.createdAt.toISOString() : ''),
      ].join(','),
    );
  }
  return rows.join('\n');
}

function triggerCsvDownload(blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `studyflow-tasks-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function validateTaskOnServer(values: TaskFormValues): Promise<TaskFormValues> {
  const localSanitized = validateAndSanitizeTaskLocally(values);

  try {
    const response = await fetch('/api/tasks/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(localSanitized),
    });

    const rawText = await response.text();
    let data: ValidateResponse<TaskFormValues> | null = null;
    try {
      data = JSON.parse(rawText) as ValidateResponse<TaskFormValues>;
    } catch {
      // Static/shared deployments without /api/* routing return HTML or plain text (e.g., 404 page).
      return localSanitized;
    }

    if (response.ok && data.valid && data.sanitized) {
      return data.sanitized;
    }

    if (response.status >= 400 && response.status < 500 && data && (data.errors || data.error)) {
      if (response.status === 404 && data.error === 'API endpoint not found.') {
        return localSanitized;
      }
      const firstFieldError = data.errors ? Object.values(data.errors)[0] : undefined;
      throw new Error(firstFieldError || data.error || 'Task validation failed.');
    }

    return localSanitized;
  } catch (err) {
    if (err instanceof TypeError) {
      // Network/offline error reaching /api; proceed with locally validated payload for Firestore.
      return localSanitized;
    }
    throw err;
  }
}

export async function exportTasksCsv(tasks: Task[]): Promise<void> {
  try {
    const response = await fetch('/api/tasks/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tasks: tasks.map((task) => ({
          title: task.title,
          category: task.category,
          description: task.description,
          dueDate: task.dueDate,
          dueTime: task.dueTime,
          priority: task.priority,
          status: task.status,
          createdAtIso: task.createdAt ? task.createdAt.toISOString() : '',
        })),
      }),
    });

    const contentType = response.headers.get('content-type') || '';
    if (response.ok && contentType.includes('text/csv')) {
      const blob = await response.blob();
      triggerCsvDownload(blob);
      return;
    }

    if (response.status >= 400 && response.status < 500 && contentType.includes('application/json')) {
      const errBody = (await response.json().catch(() => ({}))) as { error?: string };
      if (errBody.error && response.status !== 404) {
        throw new Error(errBody.error);
      }
    }
  } catch (err) {
    if (!(err instanceof TypeError)) {
      throw err;
    }
  }

  // Fallback for static/shared deployments where /api/* routes are unavailable
  const csv = buildCsvContent(tasks);
  triggerCsvDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
}
