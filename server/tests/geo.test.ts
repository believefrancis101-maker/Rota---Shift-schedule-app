import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';
import type { Server } from 'http';
import app from '../src/index';

describe('Global Geographical Selection & Country Onboarding API', () => {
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

  it('keeps country-state-city dependency in server only (never imported in Expo app)', () => {
    const appPkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../app/package.json'), 'utf8')
    );
    expect(appPkg.dependencies?.['country-state-city']).toBeUndefined();
    expect(appPkg.devDependencies?.['country-state-city']).toBeUndefined();
  });

  it('serves cached ISO 3166-1 alpha-2 countries, administrative regions, and paginated city searches', async () => {
    const countriesRes = await fetch(`${baseUrl}/api/public/geo/countries?q=Nigeria`);
    expect(countriesRes.status).toBe(200);
    expect(countriesRes.headers.get('cache-control')).toContain('max-age');
    const countriesBody: any = await countriesRes.json();
    expect(countriesBody.countries.some((c: any) => c.isoCode === 'NG' && c.name === 'Nigeria')).toBe(
      true
    );

    // Administrative regions work generically for states (NG), provinces (CA), etc.
    const ngRegionsRes = await fetch(`${baseUrl}/api/public/geo/regions?countryCode=ng`);
    expect(ngRegionsRes.status).toBe(200);
    const ngRegionsBody: any = await ngRegionsRes.json();
    expect(ngRegionsBody.countryCode).toBe('NG');
    expect(ngRegionsBody.regions.some((r: any) => r.name === 'Lagos')).toBe(true);

    const caRegionsRes = await fetch(`${baseUrl}/api/public/geo/regions?countryCode=CA`);
    expect(caRegionsRes.status).toBe(200);
    const caRegionsBody: any = await caRegionsRes.json();
    expect(caRegionsBody.regions.some((r: any) => r.name === 'Ontario')).toBe(true);

    // Paginated server-side city search filtered by region & query
    const citiesPage1 = await fetch(
      `${baseUrl}/api/public/geo/cities?countryCode=NG&regionNames=Lagos&q=ik&page=1&limit=2`
    );
    expect(citiesPage1.status).toBe(200);
    const citiesBody: any = await citiesPage1.json();
    expect(citiesBody.countryCode).toBe('NG');
    expect(citiesBody.page).toBe(1);
    expect(citiesBody.limit).toBe(2);
    expect(citiesBody.cities.length).toBeLessThanOrEqual(2);
    expect(citiesBody.cities.some((c: any) => c.name.toLowerCase().includes('ik'))).toBe(true);

    const invalidRes = await fetch(`${baseUrl}/api/public/geo/regions?countryCode=ZZZ`);
    expect(invalidRes.status).toBe(400);
  });

  it('persists ISO countryCode on Step 1 signup, updates via PATCH, and remains backward compatible when omitted', async () => {
    const emailWithCountry = `geo-ng-${Date.now()}@example.com`;
    const signupNg = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: emailWithCountry,
        password: 'StrongPassword1!',
        name: 'Chidi Obi',
        accountType: 'COMPANY',
        teamName: 'Shoprite Lagos',
        industry: 'retail',
        countryCode: 'ng',
      }),
    });
    expect(signupNg.status).toBe(201);
    const ngBody: any = await signupNg.json();
    expect(ngBody.team?.countryCode).toBe('NG');
    expect(ngBody.team?.countryName).toBe('Nigeria');

    const patchCountry = await fetch(`${baseUrl}/api/teams/${ngBody.team.id}/country`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ngBody.accessToken}`,
      },
      body: JSON.stringify({ countryCode: 'GH' }),
    });
    expect(patchCountry.status).toBe(200);
    const patchBody: any = await patchCountry.json();
    expect(patchBody.countryCode).toBe('GH');
    expect(patchBody.countryName).toBe('Ghana');

    // Backward compatibility: omitting countryCode still succeeds cleanly
    const legacySignup = await fetch(`${baseUrl}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: `legacy-org-${Date.now()}@example.com`,
        password: 'StrongPassword1!',
        name: 'Jordan Lee',
        accountType: 'COMPANY',
        teamName: 'Legacy Org',
      }),
    });
    expect(legacySignup.status).toBe(201);
    const legacyBody: any = await legacySignup.json();
    expect(legacyBody.team?.countryCode).toBeUndefined();
  });
});
