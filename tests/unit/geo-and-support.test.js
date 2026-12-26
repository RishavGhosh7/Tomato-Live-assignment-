import { describe, it, expect } from 'vitest';
import { haversineKm, estimateEtaSeconds } from '../../src/utils/geo';
import { classifyDelayReason } from '../../src/modules/support/support.service';
import { signToken, verifyToken } from '../../src/plugins/auth';

describe('Geo & ETA utilities', () => {
  it('computes reasonable haversine distance between two Bengaluru coordinates', () => {
    const dist = haversineKm(12.9716, 77.5946, 12.9352, 77.6245);
    expect(dist).toBeGreaterThan(4.5);
    expect(dist).toBeLessThan(6.0);
  });

  it('estimates ETA in seconds with minimum clamp of 30s', () => {
    expect(estimateEtaSeconds(0.01, 25)).toBe(30);
    expect(estimateEtaSeconds(5, 25)).toBe(720);
  });
});

describe('JWT helpers', () => {
  it('signs and verifies actor JWTs', () => {
    const token = signToken('actor-123', 'rider');
    const decoded = verifyToken(token);
    expect(decoded).toEqual({ sub: 'actor-123', role: 'rider' });
  });
});

describe('Support delay classifier', () => {
  const baseOrder = {
    id: 'ord-1',
    customer_id: 'cust-1',
    restaurant_id: 'rest-1',
    rider_id: null,
    status: 'PLACED',
    payment_status: 'PENDING',
    total: 250,
    delay_reason: null,
    placed_at: new Date().toISOString(),
    accepted_at: null,
    ready_at: null,
    assigned_at: null,
    picked_up_at: null,
    delivered_at: null,
    pickup_lat: 12.97,
    pickup_lng: 77.59,
    dropoff_lat: 12.98,
    dropoff_lng: 77.6,
  };

  it('classifies unpaid PLACED orders as PAYMENT_PENDING', () => {
    expect(
      classifyDelayReason(baseOrder, { expired_offer_count: 0, pending_offer_count: 0, offers: [] })
    ).toBe('PAYMENT_PENDING');
  });

  it('classifies READY orders with expired offers as OFFER_TIMEOUT_RETRIES', () => {
    expect(
      classifyDelayReason(
        { ...baseOrder, status: 'READY', payment_status: 'SUCCEEDED' },
        { expired_offer_count: 2, pending_offer_count: 0, offers: [{}, {}] }
      )
    ).toBe('OFFER_TIMEOUT_RETRIES');
  });

  it('classifies READY orders with no offers as NO_AVAILABLE_RIDERS', () => {
    expect(
      classifyDelayReason(
        { ...baseOrder, status: 'READY', payment_status: 'SUCCEEDED', delay_reason: 'NO_AVAILABLE_RIDERS' },
        { expired_offer_count: 0, pending_offer_count: 0, offers: [] }
      )
    ).toBe('NO_AVAILABLE_RIDERS');
  });
});
