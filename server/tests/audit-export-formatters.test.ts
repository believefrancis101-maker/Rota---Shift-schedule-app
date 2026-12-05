import { describe, expect, it } from 'vitest';
import {
  CSV_EXPORT_COLUMNS,
  escapeCsvCell,
  formatAuditEventsCsv,
  formatAuditEventsPdf,
} from '../src/modules/audit/auditExportService.js';
import type { AuditEventRecord } from '../src/modules/audit/auditService.js';

function makeEvent(overrides: Partial<AuditEventRecord> = {}): AuditEventRecord {
  return {
    id: 'evt-1',
    teamId: 'team-1',
    eventType: 'SHIFT_ASSIGNED',
    schemaVersion: 1,
    occurredAt: '2026-06-01T09:00:00.000Z',
    recordedAt: '2026-06-01T09:00:01.000Z',
    visibility: 'PERSONAL_AND_ADMIN',
    actorUserId: 'owner-1',
    actorMembershipId: 'mem-owner',
    actorRole: 'OWNER',
    subjectUserId: 'staff-1',
    subjectMembershipId: 'mem-staff',
    workplaceId: null,
    workplaceName: 'Ikeja Branch',
    shiftId: 'shift-1',
    resourceType: 'shift',
    resourceId: 'shift-1',
    outcome: 'SUCCESS',
    reasonCode: null,
    reasonText: 'Assigned morning shift',
    before: { status: 'OPEN', userId: null },
    after: { status: 'PUBLISHED', userId: 'staff-1' },
    metadata: { note: 'clean' },
    correlationId: 'corr-1',
    requestId: 'req-1',
    idempotencyKey: null,
    correctsEventId: null,
    ...overrides,
  };
}

describe('Audit Export Formatters (CSV & PDF Unit Suite)', () => {
  it('neutralizes CSV formula injection payloads and follows RFC 4180 quoting', () => {
    expect(escapeCsvCell('=CMD("calc")')).toBe(`"'=CMD(""calc"")"`);
    expect(escapeCsvCell('+2+3')).toBe(`'+2+3`);
    expect(escapeCsvCell('-100')).toBe(`'-100`);
    expect(escapeCsvCell('@SUM(A1:A5)')).toBe(`'@SUM(A1:A5)`);
    expect(escapeCsvCell('\t=1+1')).toBe(`'\t=1+1`);
    expect(escapeCsvCell('  =HYPERLINK("http://evil")')).toBe(`"'  =HYPERLINK(""http://evil"")"`);
    expect(escapeCsvCell('hello, "world"\nline2')).toBe(`"hello, ""world""\nline2"`);
    expect(escapeCsvCell('normal text')).toBe('normal text');
  });

  it('produces valid sanitized CSV with all expected columns and redacts secrets recursively', () => {
    const ev = makeEvent({
      reasonText: '=HYPERLINK("http://bad.example")',
      metadata: {
        nested: {
          accessToken: 'jwt-super-secret',
          password: 'Password123!',
          safeNote: 'kept',
        },
      },
    });
    const csv = formatAuditEventsCsv([ev]).toString('utf8');
    const lines = csv.trim().split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(CSV_EXPORT_COLUMNS.join(','));
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://bad.example"")"`);
    expect(lines[1]).not.toContain('accessToken');
    expect(lines[1]).not.toContain('jwt-super-secret');
    expect(lines[1]).not.toContain('password');
    expect(lines[1]).not.toContain('Password123!');
    expect(lines[1]).toContain('kept');
  });

  it('produces structurally valid multi-page PDF 1.4 documents with sanitized text and xref table', () => {
    const events: AuditEventRecord[] = [];
    for (let i = 0; i < 30; i += 1) {
      events.push(
        makeEvent({
          id: `evt-${i}`,
          eventType: i % 2 === 0 ? 'SHIFT_ASSIGNED' : 'DISPUTE_REVIEWED',
          reasonText: `Note (${i}) \\ backslash & non-ascii \u2014 dash`,
          metadata: {
            rawToken: 'secret-token-value',
            index: i,
          },
        })
      );
    }

    const pdfBuf = formatAuditEventsPdf(events, {
      teamId: 'team-1',
      exportJobId: 'job-123',
      exportScope: 'ADMIN_AUDIT',
      generatedAt: '2026-06-01T10:00:00.000Z',
      appliedRange: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-02T00:00:00.000Z', preset: null },
    });
    const pdfStr = pdfBuf.toString('latin1');

    expect(pdfStr.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdfStr).toContain('xref\n');
    expect(pdfStr).toContain('trailer\n');
    expect(pdfStr).toContain('startxref\n');
    expect(pdfStr.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdfStr).toContain('Page 1 of 2');
    expect(pdfStr).toContain('Page 2 of 2');
    expect(pdfStr).toContain('SHIFT_ASSIGNED');
    expect(pdfStr).toContain('DISPUTE_REVIEWED');
    expect(pdfStr).not.toContain('rawToken');
    expect(pdfStr).not.toContain('secret-token-value');
    expect(pdfStr).toContain('"index":0');
  });
});
