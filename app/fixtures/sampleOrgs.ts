import type {
  Department,
  OrgRole,
  ShiftScheduleItem,
  ShiftTemplate,
  TeamMemberItem,
} from '../store/schedule';

export interface SampleOrganizationBundle {
  orgId: string;
  name: string;
  inviteCode: string;
  departmentLabel: string;
  adminName: string;
  adminEmail: string;
  departments: Department[];
  roles: OrgRole[];
  shiftTemplates: ShiftTemplate[];
  members: TeamMemberItem[];
  shifts: ShiftScheduleItem[];
}

function isoOffset(dayOffset: number, hour: number): string {
  const now = new Date();
  const jsDay = now.getDay();
  const mondayDate = now.getDate() - jsDay + (jsDay === 0 ? -6 : 1);
  const d = new Date(now.getFullYear(), now.getMonth(), mondayDate + dayOffset, hour, 0, 0, 0);
  return d.toISOString();
}

export const SAMPLE_ORGANIZATIONS: SampleOrganizationBundle[] = [
  {
    orgId: 'team-st-jude-101',
    name: 'St. Jude General Hospital',
    inviteCode: 'ROTA-STJUDE-ER',
    departmentLabel: 'Departments',
    adminName: 'Dr. Sarah Okafor',
    adminEmail: 'sarah.okafor@stjude-sample.org',
    departments: [
      { id: 'dept-sj-1', orgId: 'team-st-jude-101', name: 'Intensive Care Unit (ICU)', archived: false, sortOrder: 0 },
      { id: 'dept-sj-2', orgId: 'team-st-jude-101', name: 'Emergency Department', archived: false, sortOrder: 1 },
    ],
    roles: [
      { id: 'role-sj-1', orgId: 'team-st-jude-101', name: 'Charge Nurse', archived: false, sortOrder: 0 },
      { id: 'role-sj-2', orgId: 'team-st-jude-101', name: 'Attending Doctor', archived: false, sortOrder: 1 },
    ],
    shiftTemplates: [
      { id: 'tpl-sj-1', orgId: 'team-st-jude-101', name: 'Day Ward', startTime: '07:00', endTime: '15:00', archived: false, sortOrder: 0 },
      { id: 'tpl-sj-2', orgId: 'team-st-jude-101', name: 'Night Triage', startTime: '21:00', endTime: '05:00', archived: false, sortOrder: 1 },
    ],
    members: [
      {
        id: 'mem-sj-owner',
        name: 'Dr. Sarah Okafor',
        email: 'sarah.okafor@stjude-sample.org',
        role: 'OWNER',
        skillArea: 'Attending Doctor',
        membershipStatus: 'ACTIVE',
        joinedAt: isoOffset(-10, 9),
      },
      {
        id: 'mem-sj-1',
        name: 'Nurse Ada Obi',
        email: 'ada.obi@stjude-sample.org',
        role: 'STAFF',
        skillArea: 'Charge Nurse',
        membershipStatus: 'ACTIVE',
        joinedAt: isoOffset(-7, 9),
      },
      {
        id: 'mem-sj-2',
        name: 'Dr. Tunde Bakare',
        email: 'tunde.bakare@stjude-sample.org',
        role: 'STAFF',
        skillArea: 'Attending Doctor',
        membershipStatus: 'PENDING',
        joinedAt: isoOffset(-1, 14),
      },
    ],
    shifts: [
      {
        id: 'shift-sj-1',
        teamId: 'team-st-jude-101',
        teamName: 'St. Jude General Hospital',
        roleRequired: 'Charge Nurse',
        department: 'Intensive Care Unit (ICU)',
        location: 'Intensive Care Unit (ICU)',
        startTime: isoOffset(0, 7),
        endTime: isoOffset(0, 15),
        assignedStaffName: 'Nurse Ada Obi',
        assignedStaffRole: 'Charge Nurse',
        rotationPattern: 'Day Ward',
        status: 'PUBLISHED',
        slotsNeeded: 2,
        slotsFilled: 1,
      },
      {
        id: 'shift-sj-2',
        teamId: 'team-st-jude-101',
        teamName: 'St. Jude General Hospital',
        roleRequired: 'Attending Doctor',
        department: 'Emergency Department',
        location: 'Emergency Department',
        startTime: isoOffset(1, 21),
        endTime: isoOffset(2, 5),
        assignedStaffName: 'Unassigned (Open)',
        assignedStaffRole: 'Attending Doctor',
        rotationPattern: 'Night Triage',
        status: 'OPEN',
        slotsNeeded: 1,
        slotsFilled: 0,
      },
    ],
  },
  {
    orgId: 'team-northgate-retail-202',
    name: 'Northgate Retail Co.',
    inviteCode: 'ROTA-NORTHGATE-01',
    departmentLabel: 'Departments',
    adminName: 'Jordan Taylor',
    adminEmail: 'jordan@northgate-sample.com',
    departments: [
      { id: 'dept-ng-1', orgId: 'team-northgate-retail-202', name: 'Front of House', archived: false, sortOrder: 0 },
      { id: 'dept-ng-2', orgId: 'team-northgate-retail-202', name: 'Warehouse', archived: false, sortOrder: 1 },
    ],
    roles: [
      { id: 'role-ng-1', orgId: 'team-northgate-retail-202', name: 'Cashier', archived: false, sortOrder: 0 },
      { id: 'role-ng-2', orgId: 'team-northgate-retail-202', name: 'Stock Associate', archived: false, sortOrder: 1 },
    ],
    shiftTemplates: [
      { id: 'tpl-ng-1', orgId: 'team-northgate-retail-202', name: 'Opening Floor', startTime: '08:00', endTime: '16:00', archived: false, sortOrder: 0 },
      { id: 'tpl-ng-2', orgId: 'team-northgate-retail-202', name: 'Overnight Restock', startTime: '22:00', endTime: '06:00', archived: false, sortOrder: 1 },
    ],
    members: [
      {
        id: 'mem-ng-owner',
        name: 'Jordan Taylor',
        email: 'jordan@northgate-sample.com',
        role: 'OWNER',
        skillArea: 'Store Lead',
        membershipStatus: 'ACTIVE',
        joinedAt: isoOffset(-12, 8),
      },
      {
        id: 'mem-ng-1',
        name: 'Maya Patel',
        email: 'maya.patel@northgate-sample.com',
        role: 'STAFF',
        skillArea: 'Cashier',
        membershipStatus: 'ACTIVE',
        joinedAt: isoOffset(-5, 10),
      },
      {
        id: 'mem-ng-2',
        name: 'Devon Brooks',
        email: 'devon.brooks@northgate-sample.com',
        role: 'STAFF',
        skillArea: 'Stock Associate',
        membershipStatus: 'PENDING',
        joinedAt: isoOffset(-1, 11),
      },
    ],
    shifts: [
      {
        id: 'shift-ng-1',
        teamId: 'team-northgate-retail-202',
        teamName: 'Northgate Retail Co.',
        roleRequired: 'Cashier',
        department: 'Front of House',
        location: 'Front of House',
        startTime: isoOffset(0, 8),
        endTime: isoOffset(0, 16),
        assignedStaffName: 'Maya Patel',
        assignedStaffRole: 'Cashier',
        rotationPattern: 'Opening Floor',
        status: 'PUBLISHED',
        slotsNeeded: 1,
        slotsFilled: 1,
      },
      {
        id: 'shift-ng-2',
        teamId: 'team-northgate-retail-202',
        teamName: 'Northgate Retail Co.',
        roleRequired: 'Stock Associate',
        department: 'Warehouse',
        location: 'Warehouse',
        startTime: isoOffset(1, 22),
        endTime: isoOffset(2, 6),
        assignedStaffName: 'Unassigned (Open)',
        assignedStaffRole: 'Stock Associate',
        rotationPattern: 'Overnight Restock',
        status: 'OPEN',
        slotsNeeded: 2,
        slotsFilled: 0,
      },
    ],
  },
];

export function getSampleOrgById(orgId: string): SampleOrganizationBundle | undefined {
  return SAMPLE_ORGANIZATIONS.find((o) => o.orgId === orgId);
}

export function resolveSampleOrgByInviteCode(code: string): SampleOrganizationBundle | undefined {
  const norm = code.toUpperCase().trim();
  return SAMPLE_ORGANIZATIONS.find((o) => o.inviteCode.toUpperCase() === norm);
}
