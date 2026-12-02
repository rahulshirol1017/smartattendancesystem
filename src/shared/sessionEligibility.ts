import { ClassSession } from './types.ts';

export interface KolkataNowParts {
  dateStr: string; // YYYY-MM-DD in Asia/Kolkata
  timeStr: string; // HH:mm in Asia/Kolkata
  minutes: number; // Minutes since 00:00 in Asia/Kolkata
}

export function getKolkataNowParts(now: Date = new Date()): KolkataNowParts {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(now);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  const hourNum = Number(map.hour || '0') % 24;
  const minNum = Number(map.minute || '0');
  const hh = String(hourNum).padStart(2, '0');
  const mm = String(minNum).padStart(2, '0');
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    timeStr: `${hh}:${mm}`,
    minutes: hourNum * 60 + minNum,
  };
}

export function parseTimeToMinutes(timeStr?: string | null): number | null {
  if (!timeStr) return null;
  const match = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (Number.isNaN(h) || Number.isNaN(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return null;
  }
  return h * 60 + m;
}

export interface EligibilityResult {
  eligible: boolean;
  reason?: string;
}

/**
 * Checks if a scheduled ClassSession is currently eligible for normal "Take Attendance"
 * using Indian Standard Time (Asia/Kolkata):
 *  - Scheduled for today
 *  - Scheduled start time has arrived
 *  - Scheduled end time has NOT passed
 *  - Not already finalized, conducted, cancelled, or rescheduled
 */
export function checkSessionMarkEligibility(
  session: Pick<
    ClassSession,
    'date' | 'startTime' | 'endTime' | 'status' | 'attendanceSubmitted' | 'approvalStatus'
  >,
  now: Date = new Date()
): EligibilityResult {
  if (session.approvalStatus && session.approvalStatus !== 'Approved') {
    return {
      eligible: false,
      reason: `Cannot mark attendance while session approval status is "${session.approvalStatus}".`,
    };
  }

  if (session.attendanceSubmitted || session.status === 'Conducted') {
    return {
      eligible: false,
      reason:
        'Attendance has already been finalized for this class session. Use the Attendance Correction workflow to modify submitted entries.',
    };
  }

  if (session.status === 'Cancelled' || session.status === 'Rescheduled') {
    return {
      eligible: false,
      reason: `Cannot mark attendance for a ${session.status.toLowerCase()} class session.`,
    };
  }

  const kolkata = getKolkataNowParts(now);

  if (session.date < kolkata.dateStr) {
    return {
      eligible: false,
      reason:
        'This class session date has passed. Historical attendance can only be modified through the authorized Attendance Correction workflow.',
    };
  }

  if (session.date > kolkata.dateStr) {
    return {
      eligible: false,
      reason: 'This class session is scheduled for a future date and cannot be marked yet.',
    };
  }

  const startMin = parseTimeToMinutes(session.startTime);
  const endMin = parseTimeToMinutes(session.endTime);

  if (startMin !== null && kolkata.minutes < startMin) {
    return {
      eligible: false,
      reason: `Class attendance opens at ${session.startTime} IST.`,
    };
  }

  if (endMin !== null && kolkata.minutes > endMin) {
    return {
      eligible: false,
      reason: `Class window (${session.startTime}–${session.endTime} IST) has ended. Historical corrections must use the Attendance Correction workflow.`,
    };
  }

  return { eligible: true };
}
