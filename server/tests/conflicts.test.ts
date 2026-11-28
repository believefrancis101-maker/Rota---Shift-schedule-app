import { describe, it, expect } from 'vitest';
import { detectShiftConflicts } from '../src/modules/shifts/conflicts';

describe('Rota Shift Conflict, Fatigue, Leave & Availability Tests', () => {
  const baseShiftStart = new Date('2026-06-10T07:00:00.000Z');
  const baseShiftEnd = new Date('2026-06-10T15:00:00.000Z');

  const existingShifts = [
    {
      id: 's-1',
      assignedStaffName: 'Nurse Sarah Connor',
      startTime: baseShiftStart.toISOString(),
      endTime: baseShiftEnd.toISOString(),
    },
  ];

  it('Should flag an OVERLAP error when double-booking the same staff member', () => {
    const alerts = detectShiftConflicts(
      {
        assignedStaffName: 'Nurse Sarah Connor',
        startTime: '2026-06-10T12:00:00.000Z',
        endTime: '2026-06-10T20:00:00.000Z',
      },
      existingShifts
    );

    expect(alerts.some((a) => a.type === 'OVERLAP' && a.severity === 'ERROR')).toBe(true);
  });

  it('Should flag a FATIGUE warning when rest window is under 11 hours', () => {
    const alerts = detectShiftConflicts(
      {
        assignedStaffName: 'Nurse Sarah Connor',
        startTime: '2026-06-10T21:00:00.000Z',
        endTime: '2026-06-11T05:00:00.000Z',
      },
      existingShifts
    );

    expect(alerts.some((a) => a.type === 'FATIGUE' && a.severity === 'WARNING')).toBe(true);
  });

  it('Should flag an APPROVED LEAVE error if staff has approved time off on that date', () => {
    const alerts = detectShiftConflicts(
      {
        assignedStaffName: 'Nurse Sarah Connor',
        startTime: '2026-06-12T07:00:00.000Z',
        endTime: '2026-06-12T15:00:00.000Z',
      },
      existingShifts,
      [
        {
          staffName: 'Nurse Sarah Connor',
          startDate: '2026-06-11',
          endDate: '2026-06-14',
          status: 'APPROVED',
        },
      ]
    );

    expect(alerts.some((a) => a.type === 'LEAVE' && a.severity === 'ERROR')).toBe(true);
  });

  it('Should flag AVAILABILITY warnings when assigning staff on an unavailable day or outside preferred window', () => {
    // 2026-06-13 is Saturday (dayIndex 5)
    const sarahAvail = [
      { dayIndex: 0, dayName: 'Monday', isAvailable: true, preferredWindow: 'MORNING' as const },
      { dayIndex: 5, dayName: 'Saturday', isAvailable: false, preferredWindow: 'ALL' as const },
    ];

    // Saturday unavailable check
    const satAlerts = detectShiftConflicts(
      {
        assignedStaffName: 'Nurse Sarah Connor',
        startTime: '2026-06-13T07:00:00.000Z',
        endTime: '2026-06-13T15:00:00.000Z',
      },
      [],
      [],
      sarahAvail
    );
    expect(satAlerts.some((a) => a.type === 'AVAILABILITY' && a.message.includes('Unavailable'))).toBe(true);

    // 2026-06-15 is Monday (dayIndex 0) -> assigning Evening when Sarah prefers Morning
    const monAlerts = detectShiftConflicts(
      {
        assignedStaffName: 'Nurse Sarah Connor',
        startTime: '2026-06-15T15:00:00.000Z',
        endTime: '2026-06-15T23:00:00.000Z',
      },
      [],
      [],
      sarahAvail
    );
    expect(monAlerts.some((a) => a.type === 'AVAILABILITY' && a.message.includes('prefers MORNING'))).toBe(true);
  });
});
