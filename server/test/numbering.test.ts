import { test } from 'node:test';
import assert from 'node:assert/strict';
import { US_AREA_CODES, buildPlans, isValidUsAreaCode } from '../src/numbering/plans.ts';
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

test('service numbers work in every country', () => {
  for (const country of ['US', 'GB']) {
    assert.deepEqual(['611', '0', '*86', '*97', '*43', '*3100', '*3100#'].map((c) => n.resolveDial(c, country).kind),
      ['support', 'support', 'voicemail', 'voicemail', 'echo', 'conference', 'conference'], country);
    for (const c of ['*3', '*31', '*999', '*3911x']) assert.ok(!['conference', 'support'].includes(n.resolveDial(c, country).kind), c);
  }
  assert.equal(n.resolveDial('1571', 'GB').kind, 'voicemail');
});

test('US numbers: every common way to write them, and the spare area codes are valid', () => {
  for (const i of ['(202) 555-0123', '202-555-0123', '1-202-555-0123', '+1 202-555-0123', '+12025550123', '00 1 202 555 0123', '011 1 202 555 0123']) {
    assert.equal((n.resolveDial(i, 'US') as any).e164, '+12025550123', i);
  }
  assert.equal((n.resolveDial('00 1 202 555 0123', 'GB') as any).e164, '+12025550123');
  assert.deepEqual([n.displayLocal('+12025550123'), n.display('+12025550123')], ['(202) 555-0123', '+1 (202) 555-0123']);
  for (const ac of US_AREA_CODES) assert.ok(isValidUsAreaCode(ac), ac);
});

test('UK numbers look like UK numbers', () => {
  const look = (nsn: string) => [n.displayLocal('+44' + nsn), n.display('+44' + nsn)];
  assert.deepEqual(look('7700900123'), ['07700 900123', '+44 7700 900123']);
  assert.deepEqual(look('2079460123'), ['020 7946 0123', '+44 20 7946 0123']);
  assert.deepEqual(look('2896496123'), ['028 9649 6123', '+44 28 9649 6123']);
  assert.deepEqual(look('1134960123'), ['0113 496 0123', '+44 113 496 0123']);
  assert.deepEqual(look('1214960123'), ['0121 496 0123', '+44 121 496 0123']);
  assert.equal(n.resolveDial('01632 960123', 'GB').kind, 'invalid'); // retired
  assert.deepEqual(look('3069990123'), ['0306 999 0123', '+44 306 999 0123']);
  assert.deepEqual(look('8081570123'), ['0808 157 0123', '+44 808 157 0123']);
  for (const i of ['07700 900123', '0044 7700 900123', '+44 (7700) 900-123']) assert.equal((n.resolveDial(i, 'GB') as any).e164, '+447700900123', i);
  assert.deepEqual(n.resolveDial('+44 07700 900123'), { kind: 'invalid', reason: 'extra_zero' });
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
