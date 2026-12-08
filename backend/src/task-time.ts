export interface TaskTimeInput {
  startDate?: string | null
  dueAt?: string | null
}

export interface ExistingTaskTime {
  start_date?: Date | string | null
  due_at?: Date | string | null
}

export function projectScheduleValidationError(
  startDate: string | null | undefined,
  dueAt: string | null | undefined,
  now = new Date(),
): string | null {
  if (startDate && startDate < now.toISOString().slice(0, 10)) {
    return 'Ngày bắt đầu dự án không được nằm trong quá khứ.'
  }
  if (startDate && dueAt && dueAt.slice(0, 10) < startDate) {
    return 'Ngày kết thúc dự án không được trước ngày bắt đầu.'
  }
  return null
}

export function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false
  }
  const [year, month, day] = value.split('-').map(Number)
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  )
}

export function isValidTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 40) {
    return false
  }
  const match =
    /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(
      value,
    )
  if (!match || !isValidDateOnly(match[1]) || !Number.isFinite(Date.parse(value))) {
    return false
  }
  const [, , hours, minutes, seconds = '0', offsetHours = '0', offsetMinutes = '0'] =
    match
  return (
    Number(hours) < 24 &&
    Number(minutes) < 60 &&
    Number(seconds) < 60 &&
    Number(offsetHours) < 24 &&
    Number(offsetMinutes) < 60
  )
}

function dateOnlyValue(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10)
  }
  return typeof value === 'string' ? value.slice(0, 10) : null
}

function timestampMinute(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null
  }
  const milliseconds = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(milliseconds)
    ? Math.floor(milliseconds / 60_000)
    : null
}

export function taskTimeValidationError(
  input: TaskTimeInput,
  existing: ExistingTaskTime = {},
  now = new Date(),
): string | null {
  const existingStartDate = dateOnlyValue(existing.start_date)
  const effectiveStartDate =
    input.startDate === undefined ? existingStartDate : input.startDate
  const effectiveDueAt =
    input.dueAt === undefined ? existing.due_at : input.dueAt
  const effectiveDueDate = dateOnlyValue(effectiveDueAt)
  const scheduleChanged =
    (input.startDate !== undefined && input.startDate !== existingStartDate) ||
    (input.dueAt !== undefined &&
      timestampMinute(input.dueAt) !== timestampMinute(existing.due_at))
  const hasExistingSchedule =
    (existing.start_date !== undefined && existing.start_date !== null) ||
    (existing.due_at !== undefined && existing.due_at !== null)

  if (
    (!hasExistingSchedule || scheduleChanged) &&
    effectiveStartDate &&
    effectiveDueDate &&
    effectiveStartDate > effectiveDueDate
  ) {
    return 'Ngày bắt đầu dự kiến không được sau hạn hoàn thành.'
  }

  if (
    input.startDate &&
    input.startDate !== existingStartDate &&
    input.startDate < now.toISOString().slice(0, 10)
  ) {
    return 'Ngày bắt đầu dự kiến không được nằm trong quá khứ.'
  }

  if (input.dueAt) {
    const newDueMinute = timestampMinute(input.dueAt)
    const existingDueMinute = timestampMinute(existing.due_at)
    if (
      newDueMinute !== existingDueMinute &&
      Date.parse(input.dueAt) < now.getTime()
    ) {
      return 'Hạn hoàn thành không được nằm trong quá khứ.'
    }
  }

  return null
}
