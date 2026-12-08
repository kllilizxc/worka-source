import { test, expect } from 'bun:test';
import fixtures from './fixtures.json';
import { canonicalPayload, payloadHash, transition, type ReminderPayload, type ActionStatus, type ActionEvent } from './protocol';

for (const fixture of fixtures.payloads) {
  test(fixture.name, () => {
    const payload = fixture.payload as ReminderPayload;
    expect(canonicalPayload(payload)).toBe(fixture.canonical);
    expect(payloadHash(payload)).toBe(fixture.hash);
    const reordered = Object.fromEntries(Object.entries(payload).reverse()) as unknown as ReminderPayload;
    expect(payloadHash(reordered)).toBe(fixture.hash);
    expect(payloadHash({ ...payload, scopeRevision: payload.scopeRevision + 1 })).not.toBe(fixture.hash);
  });
}
for (const fixture of fixtures.transitions) {
  test(`${fixture.from}/${fixture.event}`, () => {
    const run = () => transition(fixture.from as ActionStatus, fixture.event as ActionEvent);
    if (fixture.to === null) expect(run).toThrow();
    else expect(run()).toBe(fixture.to as ActionStatus);
  });
}
