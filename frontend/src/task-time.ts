export function taskScheduleValidationError(
  startDate: string,
  dueAt: string,
): string | null {
  if (startDate && dueAt && startDate > dueAt.slice(0, 10)) {
    return 'Ngày bắt đầu dự kiến không được sau hạn hoàn thành.'
  }
  return null
}

export function localDateTimeToTimestamp(value: string): string {
  const date = new Date(value)
  const [datePart, timePart] = value.split('T')
  if (!Number.isFinite(date.getTime()) || !datePart || !timePart) {
    throw new Error('Hạn hoàn thành không hợp lệ.')
  }

  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const absoluteOffset = Math.abs(offsetMinutes)
  const offsetHours = String(Math.floor(absoluteOffset / 60)).padStart(2, '0')
  const offsetRemainder = String(absoluteOffset % 60).padStart(2, '0')
  const time = /^\d{2}:\d{2}$/.test(timePart) ? `${timePart}:00` : timePart

  return `${datePart}T${time}${sign}${offsetHours}:${offsetRemainder}`
}
