'use strict';

const assert = require('node:assert');
const path = require('node:path');
const { test } = require('node:test');

const { missingScreens, noReading } = require(path.join(__dirname, '..', 'rootfs', 'opt', 'lianli-extras', 'lib', 'hardware'));

const fan = { device_id: 'hid:43a8:0102:1-14.3.4', family: 'WiredReceiver', name: 'TL Flex LCD Controller', has_fan: true, is_unbound_wireless: false };

test('a screen the daemon waits for is named after the fan on its hub', () => {
  const telemetry = { media_preparation: { 0: { device_id: 'serial:hid:1cbe:a018:1-14.3.3', state: 'waiting_for_device' } } };
  assert.deepStrictEqual(missingScreens(telemetry, [fan], () => 'Top'), [{ id: 'hid:1cbe:a018:1-14.3.3', fanId: fan.device_id, name: 'Top screen' }]);
  // The whole fan was taken out (its controller is gone too), or two controllers
  // share the hub so the owner is unclear: nothing to point at.
  assert.deepStrictEqual(missingScreens(telemetry, [], () => 'x'), []);
  assert.deepStrictEqual(missingScreens(telemetry, [fan, { ...fan, device_id: 'hid:43a8:0102:1-14.3.5' }], () => 'x'), []);
  // The daemon lists one screen twice: one warning.
  const twice = { media_preparation: { ...telemetry.media_preparation, 1: telemetry.media_preparation[0] } };
  assert.strictEqual(missingScreens(twice, [fan], () => 'Top').length, 1);
  // Listed again, or ready: not missing.
  assert.deepStrictEqual(missingScreens(telemetry, [{ device_id: 'hid:1cbe:a018:1-14.3.3', has_lcd: true }], () => 'x'), []);
  assert.deepStrictEqual(missingScreens({ media_preparation: { 0: { device_id: 'serial:a', state: 'ready' } } }, [], () => 'x'), []);
  assert.deepStrictEqual(missingScreens(undefined, [], () => 'x'), []);
});

test('only a wired fan at a fixed speed that reads 0 RPM has no reading', () => {
  assert.strictEqual(noReading(fan, [0], 255), true);
  assert.strictEqual(noReading(fan, [1800], 255), false);
  assert.strictEqual(noReading(fan, [], 255), false, 'nothing read yet');
  assert.strictEqual(noReading(fan, [0], 'Quiet'), false, 'curve');
  assert.strictEqual(noReading(fan, [0], '__mb_sync__'), false, 'motherboard');
  assert.strictEqual(noReading(fan, [0], 20), false, 'below the dashboard minimum');
  assert.strictEqual(noReading({ ...fan, device_id: 'wireless:aa', family: 'Tlv2Led' }, [0], 255), false, 'wireless fans report over the radio');
  assert.strictEqual(noReading({ ...fan, family: 'UniHubSl' }, [0], 255), false, 'a hub port with nothing on it reads 0');
});
