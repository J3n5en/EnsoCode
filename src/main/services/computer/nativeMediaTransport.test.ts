import { describe, expect, it } from 'vitest';
import { candidatePairRoute } from './nativeMediaTransport';

describe('nativeMediaTransport link route', () => {
  it('treats a TURN relay on either end as a relayed link', () => {
    expect(candidatePairRoute(null)).toBeNull();
    expect(candidatePairRoute({ local: { type: 'host' }, remote: { type: 'host' } })).toBe(
      'direct'
    );
    expect(candidatePairRoute({ local: { type: 'srflx' }, remote: { type: 'prflx' } })).toBe(
      'direct'
    );
    expect(candidatePairRoute({ local: { type: 'relay' }, remote: { type: 'host' } })).toBe(
      'relay'
    );
    expect(candidatePairRoute({ local: { type: 'host' }, remote: { type: 'relay' } })).toBe(
      'relay'
    );
  });
});
