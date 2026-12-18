import { beforeEach, describe, expect, it } from 'vitest';
import { mockFetch, resetMockDb } from '../src/api/mock/server';

const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const res = await mockFetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
};

describe('mock backend', () => {
  beforeEach(() => { (globalThis as any).localStorage = { s: {} as Record<string, string>, getItem(k: string) { return this.s[k] ?? null; }, setItem(k: string, v: string) { this.s[k] = v; }, removeItem(k: string) { delete this.s[k]; } }; resetMockDb(); });

  it('books, pays and cancels', async () => {
    const login = await call('POST', '/auth/login', { email: 'user@tviy.hub', password: 'User1234!' });
    const token = login.body.accessToken;
    const req = { workspaceId: 1, bookingType: 'HOURLY', bookingDates: ['2099-01-05'], startTime: '10:00', endTime: '12:00' };
    expect((await call('POST', '/bookings/calculate-price', req, token)).body).toBe(120);
    const booked = await call('POST', '/bookings', req, token);
    expect(booked.body[0].paymentStatus).toBe('UNPAID');
    expect((await call('POST', '/bookings', req, token)).status).toBe(409);
    const admin = (await call('POST', '/auth/login', { email: 'admin@tviy.hub', password: 'Admin123!' })).body.accessToken;
    expect((await call('GET', '/admin/payments', undefined, token)).status).toBe(403);
    const payments = (await call('GET', '/admin/payments', undefined, admin)).body;
    await call('PUT', `/admin/payments/${payments[0].id}/status`, { status: 'PAID', paymentMethod: 'CASH' }, admin);
    const history = await call('GET', '/users/me/bookings?page=0&size=10&scope=upcoming', undefined, token);
    expect(history.body.content[0]).toMatchObject({ status: 'CONFIRMED', paymentStatus: 'PAID' });
    expect((await call('PATCH', `/bookings/${booked.body[0].id}/cancel`, undefined, token)).body.status).toBe('CANCELLED');
  });
});
