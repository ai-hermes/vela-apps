import type { Notification } from './api';

export const date = (value: string) => new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

// Turn the stored Vela answer or failure into one display line.
export function summarizeResult(result: Notification['result']): string {
  if (!result) return '';
  if (typeof result.text === 'string') return result.text;
  return [result.kind?.replaceAll('_', ' '), result.reason].filter(Boolean).join(' · ');
}

// Describe the scheduled task that produced a notification; the schedule may
// have been deleted since, in which case only a generic label remains.
export function describeSchedule(notification: Notification): string {
  const { scheduleCron, scheduleTimezone, schedulePrompt } = notification;
  if (!scheduleCron) return 'Scheduled task';
  return [`${scheduleCron} (${scheduleTimezone ?? 'UTC'})`, schedulePrompt].filter(Boolean).join(' — ');
}
