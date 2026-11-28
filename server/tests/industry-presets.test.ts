import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Server } from 'http';
import app from '../src/index';

describe('Industry Presets & Smart Organization Suggestions API', () => {
  let server: Server;
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it('serves industry presets and recommends industry from orgName query', async () => {
    const res = await fetch(
      `${baseUrl}/api/public/industry-presets?orgName=${encodeURIComponent('St. Jude Teaching Hospital')}`
    );
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(Array.isArray(body.presets)).toBe(true);
    expect(body.presets.some((p: any) => p.key === 'healthcare')).toBe(true);
    expect(body.presets.some((p: any) => p.key === 'oil_gas')).toBe(true);
    expect(body.presets.some((p: any) => p.key === 'education')).toBe(true);
    expect(body.presets.some((p: any) => p.key === 'ngo')).toBe(true);
    expect(body.presets.some((p: any) => p.key === 'other')).toBe(true);
    expect(body.recommendedKey).toBe('healthcare');

    const oilRes = await fetch(
      `${baseUrl}/api/public/industry-presets?orgName=${encodeURIComponent('Apex Oil and Service Ltd')}`
    );
    expect((await oilRes.json() as any).recommendedKey).toBe('oil_gas');

    const ngoRes = await fetch(
      `${baseUrl}/api/public/industry-presets?orgName=${encodeURIComponent('Hope Relief NGO')}`
    );
    expect((await ngoRes.json() as any).recommendedKey).toBe('ngo');

    const schoolRes = await fetch(
      `${baseUrl}/api/public/industry-presets?orgName=${encodeURIComponent('Greenfield High School')}`
    );
    expect((await schoolRes.json() as any).recommendedKey).toBe('education');

    const bankRes = await fetch(
      `${baseUrl}/api/public/industry-presets?orgName=${encodeURIComponent('First Metro Bank')}`
    );
    expect((await bankRes.json() as any).recommendedKey).toBe('banking');

    const farmRes = await fetch(
      `${baseUrl}/api/public/industry-presets?orgName=${encodeURIComponent('Sunrise Poultry Farm')}`
    );
    expect((await farmRes.json() as any).recommendedKey).toBe('agriculture');

    const gymRes = await fetch(
      `${baseUrl}/api/public/industry-presets?orgName=${encodeURIComponent('Pulse Fitness & Spa')}`
    );
    expect((await gymRes.json() as any).recommendedKey).toBe('fitness_wellness');
  });

  it('stores explicit or keyword-inferred industry on signup and updates via PATCH', async () => {
    const email = `hospital-admin-${Date.now()}@example.com`;
    const signupRes = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email,
        password: 'StrongPassword1!',
        name: 'Dr. Ada Okafor',
        accountType: 'COMPANY',
        teamName: 'Mercy General Hospital',
      }),
    });
    expect(signupRes.status).toBe(201);
    const signupBody: any = await signupRes.json();
    expect(signupBody.team?.industry).toBe('healthcare');

    const patchRes = await fetch(`${baseUrl}/api/teams/${signupBody.team.id}/industry`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signupBody.accessToken}`,
      },
      body: JSON.stringify({
        industry: 'other',
        customIndustry: 'Diagnostic Lab',
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody: any = await patchRes.json();
    expect(patchBody.industry).toBe('other');
    expect(patchBody.customIndustry).toBe('Diagnostic Lab');

    const shiftsRes = await fetch(`${baseUrl}/api/teams/${signupBody.team.id}/shifts`, {
      headers: { Authorization: `Bearer ${signupBody.accessToken}` },
    });
    expect(shiftsRes.status).toBe(200);
    const shiftsBody: any = await shiftsRes.json();
    expect(shiftsBody.team?.industry).toBe('other');
    expect(shiftsBody.team?.customIndustry).toBe('Diagnostic Lab');

    // Verify independent categories (Branches, Departments, Locations) + multi-branch shift scoping
    const batchDepts = await fetch(`${baseUrl}/api/teams/${signupBody.team.id}/departments/batch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signupBody.accessToken}`,
      },
      body: JSON.stringify({
        category: 'Branches',
        departments: [
          { name: 'Ikeja Branch', category: 'Branches', sortOrder: 0 },
          { name: 'Lekki Branch', category: 'Branches', sortOrder: 1 },
        ],
      }),
    });
    expect(batchDepts.status).toBe(201);

    const listDepts = await fetch(`${baseUrl}/api/teams/${signupBody.team.id}/departments`, {
      headers: { Authorization: `Bearer ${signupBody.accessToken}` },
    }).then((r) => r.json() as any);
    expect(listDepts.departments.map((d: any) => d.category)).toEqual(['Branches', 'Branches']);

    const branchShift = await fetch(`${baseUrl}/api/teams/${signupBody.team.id}/shifts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signupBody.accessToken}`,
      },
      body: JSON.stringify({
        roleRequired: 'Cashier',
        department: 'Sales Floor',
        branch: 'Ikeja Branch',
        location: 'Ground Floor',
        startTime: new Date(Date.now() + 3600_000).toISOString(),
        endTime: new Date(Date.now() + 7200_000).toISOString(),
        status: 'OPEN',
      }),
    }).then((r) => r.json() as any);
    expect(branchShift.shift?.branch).toBe('Ikeja Branch');
    expect(branchShift.shift?.location).toBe('Ground Floor');
  });
});
