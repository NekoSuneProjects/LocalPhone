import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPlans } from '../src/numbering/plans.ts';
import { Numbering } from '../src/numbering/numbers.ts';

const n = new Numbering(buildPlans({ countries: ['US', 'GB'], usAreaCodes: ['202', '312'] }), 'US');

test('emergency numbers are blocked in every format', () => {
  const inputs = [
    '911', '+1 911', '1-911', '*911', '911#', '9911', '9-1-1', '112', '999', '000', '111', '988',
    '+44 999', '0999', '00112', '116123', '211', '411', '15', '17', '18', '1122', '110', '119',
  ];
  for (const i of inputs) {
    assert.equal(n.resolveDial(i).kind, 'emergency', `${i} should be blocked`);
    assert.equal(n.resolveDial(i, 'GB').kind, 'emergency', `${i} should be blocked (GB)`);
  }
});

test('support short codes work and are not emergency', () => {
  assert.deepEqual(
    [n.resolveDial('611').kind, n.resolveDial('0').kind, n.resolveDial('*86').kind],
    ['support', 'support', 'voicemail'],
  );
  assert.equal(n.resolveDial('611').display, '+1 (202) 555-0100');
  assert.equal(n.resolveDial('150', 'GB').display, '+44 7700 900000');
  assert.equal(n.resolveDial('+1 (202) 555-0100').kind, 'support');
  assert.equal(n.resolveDial('(202) 555-0101').kind, 'echo');
});

test('internal numbers parse in local and international formats', () => {
  assert.equal(n.resolveDial('202-555-0142').kind, 'internal');
  assert.equal(n.resolveDial('1 202 555 0142').kind, 'internal');
  const gb = n.resolveDial('07700 900456', 'GB');
  assert.equal(gb.kind, 'internal');
  assert.equal(gb.kind === 'internal' && gb.display, '+44 7700 900456');
  assert.equal(n.resolveDial('+44 20 7946 0456').kind, 'internal');
  assert.equal(n.resolveDial('011 44 7700 900456').kind, 'internal');
});

test('real (non-fictional) numbers never route', () => {
  for (const i of ['202-456-1111', '+1 212 555 1234', '+44 20 7123 4567', '07911 123456', '+61 2 9999 9999']) {
    assert.equal(n.resolveDial(i).kind, 'invalid', i);
  }
});

test('generated numbers are unique, in range, never reserved or emergency-looking', () => {
  const all = n.assignable('US');
  assert.equal(new Set(all).size, all.length);
  assert.ok(all.length > 100);
  for (const e of all) {
    assert.match(e, /^\+1(202|312)55501\d\d$/);
    assert.ok(!n.isSystem(e), e);
    for (const bad of ['911', '112', '111', '100', '101']) assert.ok(!e.slice(-4).includes(bad), e);
  }
  const gb = n.assignable('GB');
  assert.ok(gb.every((e) => n.locate(e)?.plan.country === 'GB' && !e.endsWith('999')));

  const takenSet = new Set(all.slice(0, all.length - 3));
  const picks = n.suggest((e) => takenSet.has(e), 5, 'US');
  assert.equal(picks.length, 3);
  assert.ok(picks.every((p) => !takenSet.has(p)));
  assert.ok(n.suggest(() => false, 5, 'US', '312').every((p) => p.startsWith('+1312')));
});

test('unknown countries cannot be enabled', () => {
  assert.throws(() => buildPlans({ countries: ['FR'], usAreaCodes: [] }));
  assert.throws(() => buildPlans({ countries: ['US'], usAreaCodes: ['911'] }));
});
