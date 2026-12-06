import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchGatus, GatusTransportError } from './gatus-transport';
import { getServiceDetails, getStatusDashboard } from './gatus';

vi.mock('server-only', () => ({}));
vi.mock('./gatus-transport', () => ({
  fetchGatus: vi.fn(),
  GatusTransportError: class extends Error { code = 'runtime-policy'; },
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('GATUS_URL', 'https://gatus.test/prefix/');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('Gatus API integration', () => {
  it('preserves dashboard, announcements, encoded service keys and uptime wire paths', async () => {
    const endpoint = { name: 'site.test', key: 'group/site name', results: [{ success: true }], events: [] };
    vi.mocked(fetchGatus).mockImplementation(async (url) => {
      if (url.endsWith('/api/v1/endpoints/statuses')) return Response.json([endpoint]);
      if (url.endsWith('/api/v1/config')) return Response.json({ announcements: [{ message: 'Scheduled work' }] });
      if (url.endsWith('/group%2Fsite%20name/statuses')) return Response.json(endpoint);
      if (url.endsWith('/group%2Fsite%20name/uptimes/30d')) return Response.json(0.999);
      throw new Error('Unexpected synthetic request');
    });
    const dashboard = await getStatusDashboard();
    expect(dashboard.connected).toBe(true);
    expect(dashboard.services[0]).toMatchObject({ key: 'group/site name', level: 'available' });
    expect(dashboard.announcements[0].message).toBe('Scheduled work');
    expect(await getServiceDetails('site-test')).toMatchObject({ uptime: 0.999, incidents: [] });
    expect(vi.mocked(fetchGatus).mock.calls.map(([url]) => url)).toContain('https://gatus.test/prefix/api/v1/endpoints/group%2Fsite%20name/uptimes/30d');
  });

  it('retains unknown-data fallback with credential-free policy diagnostics', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('GATUS_URL', 'https://synthetic-user:synthetic-password@gatus.test');
    vi.mocked(fetchGatus).mockRejectedValue(new GatusTransportError('runtime-policy'));
    const dashboard = await getStatusDashboard();
    expect(dashboard.connected).toBe(false);
    expect(dashboard.services.every((service) => service.level === 'unknown')).toBe(true);
    expect(warn).toHaveBeenCalledWith('[gatus] Request failed under TLS 1.3/hybrid-only policy (runtime-policy).');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/synthetic-user|synthetic-password|gatus\.test/);
  });
});
